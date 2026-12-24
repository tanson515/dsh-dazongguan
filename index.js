// dsh-dazongguan — Host half. 大总管：常驻事件引擎 + 来源 + LLM 判断 + 动作 + 面板 RPC + agent 工具。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { meshFetch } from './lib/mesh.js'
import { createStore, defaultDataDir, sanitizeTrigger, localDateString } from './lib/store.js'
import { createEngine } from './lib/engine.js'
import { syncTasksFromLedger, buildAgentDirectory } from './lib/insight.js'
import { hashId } from './lib/sources.js'
import { watchFrequencyLabel } from './lib/watch.js'

export const name = 'dazongguan'

export function apply(ctx, config = {}) {
  const dataDir = config?.dataDir || defaultDataDir()
  const store = createStore(dataDir)
  const engine = createEngine({ ctx, store })
  engine.start()
  ctx.effect(() => () => { engine.stop() })

  const log = (msg) => { try { ctx.logger?.info?.('dazongguan: ' + msg) } catch { /* ignore */ } }

  async function settingsForClient() {
    const s = store.loadSettings()
    return { ...s, sync: { ...s.sync, token: s.sync.token ? '••••••••' : '' } }
  }

  // ── RPC endpoints ────────────────────────────────────────────────────────
  async function handleEndpoint(endpoint, payload = {}) {
    switch (endpoint) {
      case 'overview': {
        const settings = await settingsForClient()
        const state = store.loadState()
        const events = store.loadEvents()
        const triggers = store.loadTriggers()
        const tasks = store.loadTasks()
        const digests = store.loadDigests()
        const counts = {
          new: events.filter((x) => x.status === 'new').length,
          awaiting: events.filter((x) => x.status === 'awaiting_confirm').length,
          inbox: events.filter((x) => x.status === 'new' || x.status === 'awaiting_confirm').length,
          total: events.length,
          mail: events.filter((x) => x.kind === 'mail' && x.status === 'new').length,
          read: events.filter((x) => (x.kind === 'feed' || x.kind === 'hn') && x.status === 'new').length,
          social: events.filter((x) => x.kind === 'social' && x.status === 'new').length,
          insight: events.filter((x) => x.kind === 'insight' && x.status === 'new').length,
          task: events.filter((x) => x.kind === 'task' && x.status === 'new').length,
        }
        const sel = engine.llm.resolveModel(store.loadSettings())
        const lg = store.loadLedger()
        const ledger = { generatedAt: lg.generatedAt || 0, days: lg.days || 7, items: lg.items || [], sessionCount: lg.sessionCount || 0, agents: lg.agents || {}, errors: lg.errors || {}, job: lg.job || null }
        const hb = store.loadHabits()
        const habits = { updatedAt: hb.updatedAt || 0, habits: hb.habits || [] }
        const dossiers = store.loadDossiers()
        return { settings, state, events: events.slice(0, 200), triggers, tasks, digests: digests.slice(0, 5), counts, llm: { provider: sel.provider, model: sel.model }, dataDir, running: engine.getRunning(), ledger, habits, dossiers, watches: store.loadWatches(), suggestions: store.loadSuggestions() }
      }
      case 'insight.setStatus': {
        const id = String(payload.id || '')
        const status = ['continue', 'waiting', 'done'].includes(payload.status) ? payload.status : 'continue'
        const lg = store.loadLedger()
        const it = (lg.items || []).find((x) => x.id === id)
        if (!it) throw new Error('没有这个工作项')
        it.status = status
        it.archiveReady = status === 'done'
        lg.overrides = {}
        store.saveLedger(lg)
        try {
          const tasks = store.loadTasks(); const tk = tasks.find((x) => x.insightId === id)
          if (tk) { const mapSt = status === 'done' ? 'done' : status === 'waiting' ? 'waiting' : 'doing'; if (tk.status !== mapSt) { tk.status = mapSt; tk.updatedAt = Date.now(); store.saveTasks(tasks) } }
        } catch { /* ignore */ }
        store.appendAudit({ type: 'insight_status_manual', id, status })
        return { ok: true }
      }
      case 'events.list': {
        let items = store.loadEvents()
        if (payload.status && payload.status !== 'all') items = items.filter((x) => x.status === payload.status)
        if (payload.kind) items = items.filter((x) => x.kind === payload.kind)
        return { items: items.slice(0, Math.min(500, Number(payload.limit) || 200)) }
      }
      case 'events.ack': {
        const allowed = ['new', 'read', 'dismissed', 'done']
        if (!payload.id || !allowed.includes(payload.status)) throw new Error('id 与合法 status 必填')
        const r = store.updateEvent(String(payload.id), { status: payload.status })
        if (!r) throw new Error('没有找到这条事件')
        store.appendAudit({ type: 'event_ack', eventId: r.id, status: payload.status })
        return r
      }
      case 'events.remove': {
        if (!payload.id) throw new Error('id 必填')
        store.removeEvent(String(payload.id))
        return { ok: true }
      }
      case 'events.confirm': {
        const r = await engine.confirmEvent(String(payload.id || ''))
        if (!r.ok) throw new Error(r.error || '确认执行失败')
        return r.event || r
      }
      case 'run': {
        // 与后台 tick 互斥（并发会重复投递/重复派活/洞察互相覆盖）
        const r = await engine.runManual(payload.triggerId ? String(payload.triggerId) : '')
        if (r?.busy) throw new Error(r.summary || '巡检正在进行中，请稍后再试')
        return r
      }
      case 'triggers.list': {
        return { items: store.loadTriggers() }
      }
      case 'triggers.save': {
        const input = payload.trigger && typeof payload.trigger === 'object' ? payload.trigger : payload
        const cur = store.loadTriggers()
        const existing = cur.find((t) => t.id === input.id)
        if (input.id && existing) {
          const next = sanitizeTrigger({ ...existing, ...input }, existing)
          store.saveTriggers(cur.map((t) => (t.id === next.id ? next : t)))
          return next
        }
        const next = sanitizeTrigger({ ...input, id: input.id || undefined, builtin: false, enabled: input.enabled !== false }, { builtin: false, enabled: true })
        // user-created trigger gets a stable id
        if (!input.id) next.id = `T-${hashId('t', Date.now() + Math.random()).slice(3, 11)}`
        store.saveTriggers([...cur, next])
        return next
      }
      case 'triggers.remove': {
        if (!payload.id) throw new Error('id 必填')
        const t = store.loadTriggers().find((x) => x.id === payload.id)
        if (t?.builtin) throw new Error('内置事件不能删除，可以停用')
        store.removeTrigger(String(payload.id))
        return { ok: true }
      }
      case 'settings.save': {
        const patch = payload.patch && typeof payload.patch === 'object' ? { ...payload.patch } : {}
        if (patch.sync && typeof patch.sync === 'object' && (patch.sync.token === '' || patch.sync.token === '••••••••')) delete patch.sync.token
        store.saveSettings(patch)
        store.appendAudit({ type: 'settings_saved' })
        return { settings: await settingsForClient() }
      }
      case 'onboarding.complete': {
        const patch = { onboardingDone: true }
        if (payload.analysisRange) patch.analysisRange = payload.analysisRange
        if (payload.defaultAction) patch.defaultAction = payload.defaultAction
        if (payload.interests) patch.interests = payload.interests
        if (payload.levels && typeof payload.levels === 'object') patch.levels = payload.levels
        const next = store.saveSettings(patch)
        try { await engine.ensureOwnerSession() } catch { /* ignore */ }
        return { settings: await settingsForClient() }
      }
      case 'tasks.list': return { items: store.loadTasks().filter((t) => !t.archived) }
      case 'tasks.save': {
        const t = payload.task && typeof payload.task === 'object' ? payload.task : payload
        if (!t.title) throw new Error('title 必填')
        const task = { id: t.id || `task-${Date.now()}-${Math.floor(Math.random() * 1e4)}`, title: String(t.title).slice(0, 200), status: ['todo', 'doing', 'waiting', 'review', 'paused', 'done'].includes(t.status) ? t.status : 'todo', source: String(t.source || 'user'), agent: String(t.agent || ''), nextStep: String(t.nextStep || ''), due: t.due || '', evidence: String(t.evidence || ''), notes: String(t.notes || ''), resumeWhen: String(t.resumeWhen || ''), createdAt: t.createdAt || Date.now(), updatedAt: Date.now() }
        return store.upsertTask(task)
      }
      case 'tasks.remove': { store.removeTask(String(payload.id || '')); return { ok: true } }
      case 'watches.save': {
        const w = payload.watch && typeof payload.watch === 'object' ? payload.watch : payload
        return { watch: engine.proactive.saveWatch(w) }
      }
      case 'watches.remove': {
        if (!payload.id) throw new Error('id 必填')
        return { ok: engine.proactive.removeWatch(String(payload.id)) }
      }
      case 'audit.list': return { items: store.loadAudit(Math.min(300, Number(payload.limit) || 100)) }
      case 'llm.test': {
        const r = await engine.llm.complete('用一句中文回复：大总管在线。', { maxTokens: 40 })
        return { ok: true, text: r.text, tokens: r.tokens, provider: r.provider, model: r.model }
      }
      case 'digest.latest': return { digest: store.loadDigests()[0] || null }
      case 'sync.run': { const r = await engine.sync.syncNow(store.loadSettings()); return r }
      case 'sync.status': { const s = store.loadSettings(); const st = store.loadState(); return { enabled: s.sync.enabled, url: s.sync.url, user: s.sync.user, lastSyncAt: st.lastSyncAt || 0 } }
      default: throw new Error(`unknown endpoint: ${endpoint}`)
    }
  }

  // ── agent tools ──────────────────────────────────────────────────────────
  const textOut = {
    schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
  }
  const tools = [
    {
      name: 'dazongguan_status',
      description: '查看大总管的状态：启用与否、上次巡检、未读事件数、待确认动作、LLM 用量。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => true,
      async execute() {
        const s = store.loadSettings()
        const st = store.loadState()
        const events = store.loadEvents()
        const fresh = events.filter((x) => x.status === 'new')
        const awaiting = events.filter((x) => x.status === 'awaiting_confirm')
        const last = st.lastRunAt ? new Date(st.lastRunAt).toLocaleString('zh-CN') : '还没跑过'
        const sel = engine.llm.resolveModel(s)
        const hb = store.loadHabits()
        const ah = (hb.habits || []).filter((x) => x.status !== 'retired')
        return { text: [`大总管：${s.enabled ? '已开启' : '已暂停'}；巡检默认 ${s.intervalMinutes} 分钟；静默 ${s.quiet.enabled ? `${s.quiet.start}–${s.quiet.end}` : '关闭'}；每日条数上限 ${s.dailyLimit || '无限'}；LLM：${sel.provider}/${sel.model}，今日 ${st.llmTokensToday || 0} tokens。`, `上次巡检：${last}${st.lastRunSummary ? `（${st.lastRunSummary}）` : ''}`, `收件箱：未读 ${fresh.length} 条，待确认 ${awaiting.length} 条，共 ${events.length} 条。`, `用户习惯：${ah.length} 条${ah.length ? `（${ah.slice(0, 3).map((x) => x.statement).join('；')}）` : ''}`, fresh.length ? `最近几条：\n${fresh.slice(0, 8).map((x) => `- [${x.kind}] ${x.title}（${x.source}）`).join('\n')}` : ''].filter(Boolean).join('\n') }
      },
    },
    {
      name: 'dazongguan_run',
      description: '立即执行一次大总管巡检（全部事件规则）。可传 triggerId 只跑某一条规则。',
      parameters: { type: 'object', properties: { triggerId: { type: 'string', description: '只跑这一条事件规则（可选）' } }, additionalProperties: false },
      output: textOut, timeoutMs: 180000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        let r
        try { r = await engine.runManual(args.triggerId ? String(args.triggerId) : '') }
        catch (e) { return { text: '运行失败：' + String(e?.message || e) } }
        if (r?.busy) return { text: r.summary || '巡检正在进行中，请稍后再试' }
        if (args.triggerId) {
          const t = store.loadTriggers().find((x) => x.id === args.triggerId)
          return { text: `已运行 ${t?.name || args.triggerId}：${r.summary}` }
        }
        return { text: '巡检完成：\n' + r.results.map((x) => `- ${x.id}: ${x.summary}`).join('\n') }
      },
    },
    {
      name: 'dazongguan_inbox',
      description: '列出大总管的收件箱事件（默认未读+待确认）。可按状态、类型过滤。返回 id 供 ack/confirm 使用。',
      parameters: { type: 'object', properties: { status: { type: 'string', enum: ['open', 'new', 'awaiting_confirm', 'all'], description: 'open=未读+待确认（默认）' }, kind: { type: 'string', description: 'mail/feed/hn/social/insight/task/watch' }, limit: { type: 'number', description: '默认 20，最大 50' } }, additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => true,
      async execute(args = {}) {
        let items = store.loadEvents()
        const status = args.status || 'open'
        if (status === 'open') items = items.filter((x) => x.status === 'new' || x.status === 'awaiting_confirm')
        else if (status !== 'all') items = items.filter((x) => x.status === status)
        if (args.kind) items = items.filter((x) => x.kind === args.kind)
        items = items.slice(0, Math.min(50, Number(args.limit) || 20))
        if (!items.length) return { text: '收件箱里没有符合条件的事件。' }
        return { text: items.map((x) => `#${x.id} [${x.kind}/${x.status}] ${x.title} — ${x.source}${x.url ? `\n  ${x.url}` : ''}\n  ${(x.summary || '').slice(0, 160)}`).join('\n') }
      },
    },
    {
      name: 'dazongguan_ack',
      description: '把一条大总管收件箱事件标记为已读/忽略/完成（read/dismissed/done），或恢复未读（new）。',
      parameters: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string', enum: ['new', 'read', 'dismissed', 'done'] } }, required: ['id', 'status'], additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        const r = store.updateEvent(String(args.id || ''), { status: String(args.status || 'read') })
        return { text: r ? `已把 ${r.id} 标记为 ${r.status}` : '没有找到这条事件' }
      },
    },
    {
      name: 'dazongguan_confirm',
      description: '确认执行一条 awaiting_confirm 的事件（会按事件配置的动作投递会话 / 新建会话 / 通知等）。',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      output: textOut, timeoutMs: 60000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        const r = await engine.confirmEvent(String(args.id || ''))
        return { text: r.ok ? `已确认并执行（${r.event?.delivery || '完成'}）` : `确认失败：${r.error || ''}` }
      },
    },
    {
      name: 'dazongguan_dossier',
      description: '任务档案（大总管深入调研后的任务理解）：action=get 读档案；write 写/更新档案（origin 初衷 / requirements 需求 / design 设计 / changes 变动 四节必填，另 criteria 完成标准 [{text, check:"auto"|"boss"}]、sources 出处；时间节点：startedAt 开始、due 截止/计划完成、nextAt 下一节点时间、nextNode 下一节点做什么）；list 列出建档情况。洞察发现任务后，先用工具调研（会话原文/文档/git/现状）再 write。',
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['get', 'write', 'list'] },
        taskId: { type: 'string' },
        origin: { type: 'string', description: '初衷：老板为什么做这个、要解决什么' },
        requirements: { type: 'string', description: '需求：做什么、范围、不做什么' },
        design: { type: 'string', description: '设计：方案、架构、关键决策' },
        changes: { type: 'string', description: '变动：最近改了什么、现在到哪一步' },
        startedAt: { type: 'string', description: '开始时间（如 2026-12-23 或 12-23）' },
        due: { type: 'string', description: '截止/计划完成时间（没有就写「待定」）' },
        nextAt: { type: 'string', description: '下一节点时间（下一件要交付或检查的时间）' },
        nextNode: { type: 'string', description: '下一节点做什么' },
        criteria: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, check: { type: 'string', enum: ['auto', 'boss'] } }, required: ['text'] } },
        sources: { type: 'array', items: { type: 'string' } },
      }, required: ['action'] },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        const a = args
        const tasks = store.loadTasks().filter((t) => !t.archived)
        const doss = store.loadDossiers()
        if (a.action === 'list') {
          return { text: tasks.map((t) => `${t.id} [${t.status}] ${t.title} — ${doss[t.id] ? '已建档' : '未建档'}`).join('\n') || '任务看板是空的。' }
        }
        const id = String(a.taskId || '')
        if (!id) return { text: '需要 taskId（用 dazongguan_task action=list 或 dazongguan_dossier action=list 查）' }
        const task = tasks.find((t) => t.id === id || t.insightId === id)
        if (!task) return { text: '没有这个任务：' + id }
        if (a.action === 'get') {
          const d = doss[task.id]
          if (!d) return { text: '《' + task.title + '》还没有档案（未建档），请先调研再 write。' }
          const when = new Date(d.updatedAt).toLocaleString('zh-CN')
          return { text: ['《' + task.title + '》任务档案（更新 ' + when + '）', '【初衷】' + d.origin, '【需求】' + d.requirements, '【设计】' + d.design, '【变动】' + d.changes, '【时间节点】起 ' + (d.startedAt || '-') + ' · 截止 ' + (d.due || '-') + ' · 下一节点 ' + (d.nextAt || '-') + ' ' + (d.nextNode || ''), '【完成标准】' + (d.criteria || []).map((c) => '[' + c.check + '] ' + c.text).join('；'), '【出处】' + (d.sources || []).join('；')].join('\n') }
        }
        if (a.action === 'write') {
          const s = (v) => String(v || '').trim()
          const origin = s(a.origin), requirements = s(a.requirements), design = s(a.design), changes = s(a.changes)
          if (!origin || !requirements || !design || !changes) return { text: '四节必填：origin（初衷）、requirements（需求）、design（设计）、changes（变动）。原始 agent 没有文档也要根据你读到的证据自己形成；不确定的写「待核实」。' }
          const criteria = Array.isArray(a.criteria) ? a.criteria.filter((x) => x && x.text).slice(0, 20).map((x) => ({ text: String(x.text).slice(0, 300), check: x.check === 'boss' ? 'boss' : 'auto' })) : []
          const sources = Array.isArray(a.sources) ? a.sources.map(String).slice(0, 30) : []
          const startedAt = s(a.startedAt).slice(0, 40), due = s(a.due).slice(0, 40), nextAt = s(a.nextAt).slice(0, 40), nextNode = s(a.nextNode).slice(0, 120)
          const prev = doss[task.id] || {}
          const rec = { taskId: task.id, title: task.title, origin, requirements, design, changes, startedAt, due, nextAt, nextNode, criteria, sources, stem: engine.dossierStemOfTask(task.id) || '', createdAt: prev.createdAt || Date.now(), updatedAt: Date.now() }
          doss[task.id] = rec
          store.saveDossiers(doss)
          try {
            fs.mkdirSync(store.files.dossierDir, { recursive: true })
            const md = ['# 任务档案 · ' + task.title, '', '- taskId: ' + task.id, '- 状态: ' + task.status, '- 负责 agent: ' + (task.agent || '(未标注)'), '- 最近更新: ' + new Date(rec.updatedAt).toLocaleString('zh-CN'), '', '## 初衷', origin, '', '## 需求', requirements, '', '## 设计', design, '', '## 变动', changes, '', '## 时间节点', '- 开始: ' + (startedAt || '-'), '- 截止/计划完成: ' + (due || '-'), '- 下一节点: ' + (nextAt || '-') + ' ' + (nextNode || ''), '', '## 完成标准', ...(criteria.length ? criteria.map((c) => '- [' + c.check + '] ' + c.text) : ['- （未写）']), '', '## 出处', ...(sources.length ? sources.map((x) => '- ' + x) : ['- （未写）']), ''].join('\n')
            fs.writeFileSync(path.join(store.files.dossierDir, String(task.id).replace(/[^a-zA-Z0-9_-]/g, '_') + '.md'), md, 'utf8')
          } catch { /* md 写失败不影响档案保存 */ }
          const all = store.loadTasks(); const cur = all.find((t) => t.id === task.id)
          if (cur) { cur.dossierUpdatedAt = Date.now(); if (startedAt) cur.startedAt = startedAt; if (due) cur.due = due; if (nextAt) cur.nextAt = nextAt; if (nextNode) cur.nextNode = nextNode; store.saveTasks(all) }
          store.appendAudit({ type: 'dossier_written', taskId: task.id, title: task.title })
          return { text: '已写入任务档案：' + task.title + '（' + criteria.length + ' 条完成标准）' }
        }
        return { text: 'action 只能是 get / write / list' }
      },
    },
    {
      name: 'dazongguan_task',
      description: '管理大总管的任务看板（任务总账）：add/list/update/remove。状态 todo/doing/waiting/review/paused/done。paused=已暂停（条件未达/等硬件/等外部结果/老板让冻结）：恢复条件写 resumeWhen；暂停期间不进「在跑/等你决定」、不催、不派活，等条件满足或老板说恢复再改回。状态与下一步由大总管/老板维护，洞察不会自动覆盖。',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['add', 'list', 'update', 'remove'] }, id: { type: 'string' }, title: { type: 'string' }, status: { type: 'string', enum: ['todo', 'doing', 'waiting', 'review', 'paused', 'done'] }, nextStep: { type: 'string' }, due: { type: 'string', description: '截止/计划完成时间' }, nextAt: { type: 'string', description: '下一节点时间' }, nextNode: { type: 'string', description: '下一节点做什么' }, startedAt: { type: 'string', description: '开始时间' }, resumeWhen: { type: 'string', description: '暂停时的恢复条件（如：等朋友复测结果 / 等摄像头到货 / 等老板指示）' }, agent: { type: 'string' }, notes: { type: 'string' } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'list') {
          const list = store.loadTasks().filter((t) => !t.archived)
          if (!list.length) return { text: '任务看板是空的。' }
          return { text: list.map((t) => `${t.id} [${t.status}] ${t.title}${t.agent ? ` [${t.agent}]` : ''}${t.nextStep ? ` → ${t.nextStep}` : ''}${t.startedAt ? ` · 起 ${t.startedAt}` : ''}${t.nextAt ? ` · 节点 ${t.nextAt} ${t.nextNode || ''}` : ''}${t.due ? ` · 截止 ${t.due}` : ''}${t.resumeWhen ? ` · 恢复条件 ${t.resumeWhen}` : ''}`).join('\n') }
        }
        const OK_ST = ['todo', 'doing', 'waiting', 'review', 'paused', 'done']
        if (args.status !== undefined && !OK_ST.includes(args.status)) return { text: 'status 只能是 ' + OK_ST.join(' / ') }
        if (args.action === 'add') {
          if (!args.title) return { text: 'add 需要 title' }
          const t = store.upsertTask({ id: `task-${Date.now()}-${Math.floor(Math.random() * 1e4)}`, title: args.title, status: args.status || 'todo', source: 'agent', nextStep: args.nextStep || '', due: args.due || '', nextAt: args.nextAt || '', nextNode: args.nextNode || '', startedAt: args.startedAt || '', resumeWhen: args.resumeWhen || '', agent: args.agent || '', notes: args.notes || '' })
          return { text: `已添加任务 ${t.id}：${t.title}` }
        }
        if (args.action === 'update') {
          if (!args.id) return { text: 'update 需要 id' }
          const cur = store.loadTasks().find((t) => t.id === args.id)
          if (!cur) return { text: '没有找到这个任务' }
          const patch = {}
          for (const k of ['title', 'status', 'nextStep', 'due', 'nextAt', 'nextNode', 'startedAt', 'resumeWhen', 'agent', 'notes']) if (args[k] !== undefined) patch[k] = args[k]
          store.upsertTask({ ...cur, ...patch })
          return { text: `已更新任务 ${args.id}` }
        }
        if (args.action === 'remove') {
          if (!args.id) return { text: 'remove 需要 id' }
          store.removeTask(args.id)
          return { text: `已删除任务 ${args.id}` }
        }
        return { text: '未知 action' }
      },
    },
    {
      name: 'dazongguan_insight',
      description: '查看/修改「行为洞察」工作台账：list 列出工作项（状态/摘要/下一步），setStatus 改工作项状态（continue=需要继续推进 / waiting=等待中 / done=已完成），并同步任务看板。',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'setStatus'] }, id: { type: 'string', description: '工作项 id（list 里可见）' }, status: { type: 'string', enum: ['continue', 'waiting', 'done'] } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'list') {
          const lg = store.loadLedger()
          const items = lg.items || []
          if (!items.length) return { text: '行为洞察台账还是空的（行为洞察还没跑完）。' }
          return { text: items.map((x) => `${x.id} [${x.status}] ${x.title}${x.nextSteps && x.nextSteps.length ? ` → ${x.nextSteps[0]}` : ''}`).join('\n') }
        }
        if (args.action === 'setStatus') {
          if (!args.id || !args.status) return { text: 'setStatus 需要 id 和 status' }
          const lg = store.loadLedger()
          const it = (lg.items || []).find((x) => x.id === args.id)
          if (!it) return { text: '没有找到这个工作项' }
          it.status = args.status
          it.archiveReady = args.status === 'done'
          lg.overrides = {} // 不再把洞察状态永久钉死；任务状态由任务看板权威维护
          store.saveLedger(lg)
          try {
            const r = syncTasksFromLedger(store.loadTasks(), lg)
            const tk = r.tasks.find((x) => x.insightId === it.id)
            if (tk) { const mapSt = args.status === 'done' ? 'done' : args.status === 'waiting' ? 'waiting' : 'doing'; if (tk.status !== mapSt) { tk.status = mapSt; tk.updatedAt = Date.now(); r.changed += 1 } }
            if (r.changed) store.saveTasks(r.tasks)
          } catch { /* ignore */ }
          store.appendAudit({ type: 'insight_status_manual', id: it.id, status: it.status, via: 'tool' })
          return { text: `已把「${it.title}」标为 ${args.status}（任务看板已同步）` }
        }
        return { text: '未知 action' }
      },
    },
    {
      name: 'dazongguan_dispatch',
      description: '把任务派给其他 agent（agent-mesh 任务总线），或让它继续之前的对话：action=send 发给 opencode / hermes / dsh（跨机写 d70/opencode；不带 session=新建会话，带 session=续接之前的对话）；sessions 列出该 agent 最近的会话（仅 opencode 支持；dsh/hermes 用 action=agents 的「任务归口」拿原会话候选 id）；status 查任务进度/结果；agents 看各 agent/子角色分工、当前忙闲与派活规则（派活前先查它）；tasks 看最近任务。续接优先：同一条任务/项目先回原负责 agent 的原会话（action=sessions 拿 session id → send 带 session），不得因开发类改派其他 agent；原会话过长才在原 agent 新建会话并附任务总结/目录/已有文档。老板的活该由别的 agent 做时用它，不要自己硬做。',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['send', 'status', 'agents', 'tasks', 'sessions'] }, agent: { type: 'string', description: '目标 agent：opencode / hermes / dsh / d70/opencode' }, message: { type: 'string', description: '任务说明（含目录/文件/目标/验收）' }, session: { type: 'string' }, cwd: { type: 'string' }, wait: { type: 'boolean', description: 'true = 等这一轮跑完再返回结果（长任务别用）' }, taskId: { type: 'string' } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 60000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        try {
          if (args.action === 'agents') {
            let d = null
            try { d = await meshFetch('/agents') } catch { d = null }
            const local = (d?.agents || []).map((a) => `${a.id}（${a.type}${a.cwd ? '，' + a.cwd : ''}）`).join('、')
            const rem = (d?.remotes || []).map((r) => `${r.name || r.id || r.machine || '?'}:${r.online === false ? '离线' : '在线'}`).join('、')
            const dir = buildAgentDirectory(store.loadLedger(), store.loadTasks(), Date.now())
            return { text: `可派活的 agent（mesh）：${local || '无'}${rem ? `；远端：${rem}` : ''}\n\n${dir}` }
          }
          if (args.action === 'tasks') {
            const d = await meshFetch('/tasks?limit=10')
            return { text: (d.tasks || []).map((t) => `${t.id} [${t.status}] ${t.agent} · ${String(t.message || '').slice(0, 60)}`).join('\n') || '没有任务' }
          }
          if (args.action === 'sessions') {
            if (!args.agent) return { text: 'sessions 需要 agent' }
            const d = await meshFetch('/agents/' + encodeURIComponent(args.agent) + '/sessions?limit=10')
            if (!d.supported) return { text: '该 agent 不支持列出会话：' + (d.note || '') }
            return { text: (d.sessions || []).map((s) => `${s.id} · ${s.title || s.name || ''} · ${s.updated || s.updatedAt || ''}`).join('\n') || '没有会话' }
          }
          if (args.action === 'status') {
            if (!args.taskId) return { text: 'status 需要 taskId' }
            const t = await meshFetch('/tasks/' + encodeURIComponent(args.taskId))
            const result = t.result ? String(typeof t.result === 'string' ? t.result : JSON.stringify(t.result)).slice(0, 4000) : null
            return { text: JSON.stringify({ id: t.id, agent: t.agent, status: t.status, createdAt: t.createdAt, startedAt: t.startedAt, finishedAt: t.finishedAt, durationMs: t.durationMs, result, error: t.error || null }, null, 1) }
          }
          if (!args.agent || !args.message) return { text: 'send 需要 agent 和 message' }
          const body = { agent: args.agent, message: args.message, from: 'dazongguan', waitTurn: args.wait === true }
          if (args.session) body.session = args.session
          if (args.cwd) body.cwd = args.cwd
          const d = await meshFetch('/send', { method: 'POST', body })
          store.appendAudit({ type: 'dispatch', agent: args.agent, taskId: d.taskId, by: 'dazongguan' })
          let taskNote = ''
          try {
            const now = Date.now()
            const firstLine = String(args.message || '').replace(/^【[^】]*】\s*/, '').split('\n')[0].trim()
            store.upsertTask({
              id: 'task-mesh-' + d.taskId,
              title: (firstLine || ('派活给 ' + args.agent)).slice(0, 90),
              status: 'todo',
              nextStep: `已派给 ${args.agent}，等待开始（mesh ${d.taskId}）`,
              agent: args.agent,
              notes: String(args.message || '').slice(0, 2000),
              source: 'dispatch',
              meshTaskId: d.taskId,
              session: String(args.session || ''),
              continued: !!args.session,
              meshStatus: 'queued',
              createdAt: now,
              updatedAt: now,
            })
            taskNote = '已加入任务看板。'
          } catch (e) { store.appendAudit({ type: 'dispatch_task_error', error: String(e?.message || e).slice(0, 120) }) }
          return { text: `已派给 ${args.agent}，taskId=${d.taskId}（status=${d.status}）。${taskNote}用 {action:"status", taskId:"${d.taskId}"} 查结果。` }
        } catch (e) { return { text: '派活失败：' + String(e?.message || e) } }
      },
    },
    {
      name: 'dazongguan_watch',
      description: '管理「关注」清单（看外部世界：看什么话题、去哪里看、什么情况值得说、多久看一次）。action=list 查看；add/update 新增/修改（topic 关注什么必填；sources 去哪里看；condition 什么情况值得说；frequency hourly/daily/weekly；at HH:MM；weekday 1=周一…7=周日；agent 指定谁去看可空=大总管自己；enabled）；remove 删除；record 是大总管到点查看后回写结果（id、taskId、summary 看到了什么、worthTelling 是否值得告诉老板、worthDoing 是否可能值得做、relatedTaskIds）。老板说「帮我盯着/关注 XX」「别盯 XX 了」「把 XX 改成每天看」时用 add/update/remove。',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'add', 'update', 'remove', 'record'] }, id: { type: 'string' }, topic: { type: 'string' }, sources: { type: 'string', description: '去哪里看：网站/站点/搜索词/账号/仓库等' }, condition: { type: 'string', description: '什么情况下值得告诉老板' }, frequency: { type: 'string', enum: ['hourly', 'daily', 'weekly'] }, at: { type: 'string', description: 'HH:MM，daily/weekly 用，默认 09:00' }, weekday: { type: 'number', description: 'weekly 用：1=周一 … 7=周日' }, agent: { type: 'string', description: '指定谁去看，留空=大总管自己' }, enabled: { type: 'boolean' }, taskId: { type: 'string', description: 'record 时：查看任务 id' }, summary: { type: 'string', description: 'record 时：这次看到什么（一两句）或失败原因' }, worthTelling: { type: 'boolean' }, worthDoing: { type: 'boolean' }, failed: { type: 'boolean', description: 'record 时：查不了/被登录挡住/打不开=true（不要编内容）' }, relatedTaskIds: { type: 'array', items: { type: 'string' } } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 8000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        try {
          const p = engine.proactive
          if (args.action === 'list') {
            const st = p.listWatches()
            if (!st.items.length) return { text: '关注清单是空的。（老板可在对话里说关注什么，或在插件「关注」页新增）' }
            return { text: st.items.map((w) => `- ${w.id} [${w.enabled === false ? '暂停' : '启用'}]《${w.topic}》看哪里：${w.sources || '自行搜索'}；什么情况说：${w.condition || '有新变化才说'}；多久：${watchFrequencyLabel(w)}${w.lastResultAt ? `；上次（${new Date(w.lastResultAt).toLocaleString('zh-CN', { hour12: false })}）：${String(w.lastResult || '').slice(0, 160)}` : ''}`).join('\n') }
          }
          if (args.action === 'add') {
            if (!args.topic || !args.sources) return { text: 'add 需要 topic（关注什么话题）和 sources（去哪里看）' }
            const w = p.saveWatch({ ...args, origin: 'chat' })
            return { text: `已添加关注 ${w.id}《${w.topic}》，${watchFrequencyLabel(w)}查看；可在「关注」页查看或修改。` }
          }
          if (args.action === 'update') {
            if (!args.id) return { text: 'update 需要 id' }
            const w = p.saveWatch(args)
            return { text: `已更新关注 ${w.id}《${w.topic}》，${watchFrequencyLabel(w)}。` }
          }
          if (args.action === 'remove') {
            if (!args.id) return { text: 'remove 需要 id' }
            return { text: p.removeWatch(args.id) ? `已删除关注 ${args.id}` : '没有找到这个关注项' }
          }
          if (args.action === 'record') {
            if (!args.id) return { text: 'record 需要关注项 id' }
            const r = p.recordWatch(args)
            if (r.failed) {
              if (r.tellBoss) return { text: `该关注项已连续 ${r.failCount} 次查看失败（${r.watch.lastError}）。请在会话里如实告诉老板这个源暂时看不了，不要编内容；可在关注页改来源/条件。` }
              return { text: `已记录查看失败（第 ${r.failCount} 次）；还没到两次，本轮不用打扰老板。` }
            }
            const wt = args.worthTelling === true
            const wd = args.worthDoing === true
            if (wt) return { text: '已回写关注项：本次有值得说的内容。请在本轮回复里直接告诉老板看到了什么并附来源链接；只读，不要编。' }
            if (wd) return { text: '已回写关注项：本次发现可能值得做（已留在关注结果里）。下一次「值得做」评审（默认每天一次，可配）会考虑；不要当场调研或动手。' }
            return { text: '已回写关注项：本次无值得说/值得做的内容；查看任务已自动归档（不占任务页）。' }
          }
          return { text: '未知 action' }
        } catch (e) { return { text: '关注操作失败：' + String(e?.message || e) } }
      },
    },
    {
      name: 'dazongguan_suggestions',
      description: '管理插件主动筛出的「值得做」建议：发现合格候选就立即发到大总管会话，**不限每天条数**；提示方式按设置 discovery.mode 三档（默认先提一嘴=不调研不动手；主动调研=先只读查清再汇报；主动做=无需等老板确认直接推进，但付款/发帖/对外发消息/删除/改生产等外部副作用仍先问老板）。action=list 看最近建议；respond 传老板的决定：{id, decision:"accept"|"reject", note?}；resume 是老板说「继续找值得做的事」时提前恢复被连续拒绝暂停 7 天的建议。只有老板明确说做/不做时才 accept/reject（主动做模式已自动 accept 的除外）；accept 会把建议关联到原任务或转成正式任务。不要替老板决定。非主动调研/主动做模式下，老板同意前绝不先调研、派活或动手（调研要花 token）。',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'respond', 'resume'] }, id: { type: 'string' }, decision: { type: 'string', enum: ['accept', 'reject'] }, note: { type: 'string' } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        try {
          const p = engine.proactive
          if (args.action === 'list') {
            const st = p.listSuggestions()
            const items = (st.items || []).slice(-20).reverse()
            if (!items.length) return { text: '还没有主动建议。' }
            return { text: items.map((s) => `- ${s.id} [${s.status}]《${s.title}》为什么：${s.why || ''}${(s.relatedTaskIds || []).length ? '；关联：' + s.relatedTaskIds.join(',') : ''}${s.status === 'offered' ? '；等老板回做/不做' : ''}`).join('\n') }
          }
          if (args.action === 'respond') {
            if (!args.id || !args.decision) return { text: 'respond 需要 id 和 decision（accept/reject）' }
            const r = p.respondSuggestion({ id: args.id, decision: args.decision, note: args.note })
            return { text: r.text || (r.ok ? '已处理' : '未处理') }
          }
          if (args.action === 'resume') {
            p.resumeSuggestions()
            return { text: '已恢复主动建议：取消连续拒绝的 7 天暂停；之后按设置的频率继续（默认每天一次）。' }
          }
          return { text: '未知 action' }
        } catch (e) { return { text: '建议操作失败：' + String(e?.message || e) } }
      },
    },
    {
      name: 'dazongguan_habits',
      description: '读取「行为洞察」提炼的用户习惯（用户习惯用哪个 agent / 子 agent 做什么类型的工作、身份安排、工作流程等）。大总管给建议或安排工作前先看这个。',
      parameters: { type: 'object', properties: { all: { type: 'boolean', description: '包含已失效的习惯（默认只给有效）' } }, additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => true,
      async execute(args = {}) {
        const h = store.loadHabits()
        const list = (h.habits || []).filter((x) => args.all || x.status !== 'retired')
        if (!list.length) return { text: '还没有用户习惯（行为洞察还没跑完或没有足够数据）。' }
        return { text: list.map((x) => `- [${x.kind}] ${x.statement}（${x.confidence}${x.evidence ? `；依据：${x.evidence}` : ''}）`).join('\n') }
      },
    },
    {
      name: 'dazongguan_prefs',
      description: '读取或修改大总管设置：兴趣词、每日上限、静默、LLM 预算、动作级别策略、默认动作、投递会话、找「值得做」的频率与方式等。老板说「以后发现值得做先自己调研/直接去做/还是先问我」时用 discoveryMode 改：ask=先提一嘴（默认，不调研不动手）、research=主动调研（只读查清再汇报）、do=主动做（直接推进，外部副作用仍先问）。',
      parameters: { type: 'object', properties: { interests: { type: 'array', items: { type: 'string' } }, intervalMinutes: { type: 'number' }, dailyLimit: { type: 'number' }, quietEnabled: { type: 'boolean' }, quietStart: { type: 'string' }, quietEnd: { type: 'string' }, analysisRange: { type: 'string', enum: ['all', '7d', '14d', '30d'] }, defaultAction: { type: 'string', enum: ['A0', 'A1', 'A2', 'A3', 'A4'] }, llmBudget: { type: 'number' }, sessionId: { type: 'string' }, levels: { type: 'object' }, enabled: { type: 'boolean' }, discoveryEnabled: { type: 'boolean', description: '是否主动找「值得做」的事（默认开）' }, discoveryHours: { type: 'number', description: '多久找一次值得做的事（小时，默认 24）' }, discoveryMode: { type: 'string', enum: ['ask', 'research', 'do'], description: '发现后怎么做：ask=先提一嘴（默认，不调研不动手）；research=主动调研（只读查清再汇报）；do=主动做（无需先等老板同意，直接调研/推进；外部副作用仍先问）' } }, additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        const patch = {}
        for (const k of ['interests', 'intervalMinutes', 'dailyLimit', 'analysisRange', 'defaultAction', 'enabled']) if (args[k] !== undefined) patch[k] = args[k]
        if (args.quietEnabled !== undefined) patch.quiet = { ...(patch.quiet || {}), enabled: !!args.quietEnabled }
        if (args.quietStart !== undefined) patch.quiet = { ...(patch.quiet || {}), start: args.quietStart }
        if (args.quietEnd !== undefined) patch.quiet = { ...(patch.quiet || {}), end: args.quietEnd }
        if (args.llmBudget !== undefined) patch.llm = { ...(patch.llm || {}), dailyBudget: Number(args.llmBudget) || 0 }
        if (args.sessionId !== undefined) patch.channels = { ...(patch.channels || {}), sessionId: args.sessionId }
        if (args.levels !== undefined) patch.levels = args.levels
        if (args.discoveryEnabled !== undefined || args.discoveryHours !== undefined || args.discoveryMode !== undefined) patch.discovery = { ...(patch.discovery || {}), ...(args.discoveryEnabled !== undefined ? { enabled: !!args.discoveryEnabled } : {}), ...(args.discoveryHours !== undefined ? { hours: Number(args.discoveryHours) || 24 } : {}), ...(args.discoveryMode !== undefined ? { mode: ['ask', 'research', 'do'].includes(args.discoveryMode) ? args.discoveryMode : 'ask' } : {}) }
        const s = Object.keys(patch).length ? store.saveSettings(patch) : store.loadSettings()
        return { text: `当前设置：开启=${s.enabled}；间隔 ${s.intervalMinutes} 分钟；每日上限 ${s.dailyLimit || '无限'}；静默 ${s.quiet.enabled ? `${s.quiet.start}–${s.quiet.end}` : '关闭'}；分析范围 ${s.analysisRange}；默认动作 ${s.defaultAction}；LLM 预算 ${s.llm.dailyBudget || '无限'}；级别 ${JSON.stringify(s.levels)}；兴趣：${s.interests.join('、') || '无'}；找「值得做」：${s.discovery.enabled ? `每 ${s.discovery.hours} 小时` : '关闭'}，方式：${s.discovery.mode === 'research' ? '主动调研（先只读查清再汇报）' : s.discovery.mode === 'do' ? '主动做（直接推进；外部副作用仍先问）' : '先提一嘴（默认，不调研不动手）'}。` }
      },
    },
  ]
  try {
    ctx.inject(['tools'], (scoped) => {
      for (const def of tools) {
        try { scoped.effect(() => scoped.tools.register(def)) } catch (e) { log('tool register failed: ' + String(e?.message || e)) }
      }
    })
  } catch (e) { log('tools service unavailable: ' + String(e?.message || e)) }

  // ── RPC route ────────────────────────────────────────────────────────────
  try {
    ctx.inject(['connection'], (scoped) => {
      const conn = scoped?.connection
      if (!conn?.fetch?.register) return
      scoped.effect(() => conn.fetch.register({
        path: '/api/dazongguan',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let envelope
          try { envelope = await request.json() } catch { return new Response('body is not JSON', { status: 400 }) }
          if (!envelope || envelope.type !== 'client-request' || typeof envelope.rpcId !== 'string' || typeof envelope.payload !== 'object' || envelope.payload === null) {
            return new Response('invalid envelope', { status: 400 })
          }
          const { endpoint, ...payload } = envelope.payload
          let result
          try { result = { ok: true, value: await handleEndpoint(String(endpoint || ''), payload) } }
          catch (e) { result = { ok: false, error: { message: String(e?.message || e) } } }
          return Response.json({ type: 'server-response', rpcId: envelope.rpcId, result })
        },
      }), 'dazongguan: rpc route')
    })
  } catch (e) { log('rpc route unavailable: ' + String(e?.message || e)) }

  log('ready at ' + dataDir)
}
