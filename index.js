// dsh-dazongguan — Host half. 大总管：常驻事件引擎 + 来源 + LLM 判断 + 动作 + 面板 RPC + agent 工具。
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createStore, defaultDataDir, sanitizeTrigger, localDateString } from './lib/store.js'
import { createEngine } from './lib/engine.js'
import { syncTasksFromLedger } from './lib/insight.js'
import { fetchMail, hashId } from './lib/sources.js'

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
    let hasPass = false
    try { hasPass = await engine.hasMailPass() } catch { /* ignore */ }
    const mailAccounts = []
    for (const a of s.sources.mailAccounts || []) {
      let hp = false
      try { hp = await engine.hasMailPass(a.id) } catch { /* ignore */ }
      mailAccounts.push({ ...a, hasPass: hp })
    }
    return { ...s, sync: { ...s.sync, token: s.sync.token ? '••••••••' : '' }, sources: { ...s.sources, mail: { ...s.sources.mail, hasPass }, mailAccounts } }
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
        return { settings, state, events: events.slice(0, 200), triggers, tasks, digests: digests.slice(0, 5), counts, llm: { provider: sel.provider, model: sel.model }, dataDir, running: engine.getRunning(), ledger, habits }
      }
      case 'insight.setStatus': {
        const id = String(payload.id || '')
        const status = ['continue', 'waiting', 'done'].includes(payload.status) ? payload.status : 'continue'
        const lg = store.loadLedger()
        const it = (lg.items || []).find((x) => x.id === id)
        if (!it) throw new Error('没有这个工作项')
        it.status = status
        it.archiveReady = status === 'done'
        lg.overrides = { ...(lg.overrides || {}), [id]: status }
        store.saveLedger(lg)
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
        if (payload.triggerId) {
          const t = store.loadTriggers().find((x) => x.id === payload.triggerId)
          if (!t) throw new Error('没有这个事件规则')
          return await engine.runTrigger(t, { manual: true })
        }
        return await engine.runAllNow()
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
        let pass = ''
        if (patch.sources?.mail && typeof patch.sources.mail === 'object') {
          const m = { ...patch.sources.mail }
          if (m.pass !== undefined) {
            pass = String(m.pass || '')
            delete m.pass
          }
          patch.sources = { ...patch.sources, mail: m }
        }
        if (pass) await engine.setMailPass(pass)
        if (Array.isArray(patch.sources?.mailAccounts)) {
          const cleaned = []
          for (const a of patch.sources.mailAccounts) {
            if (!a || typeof a !== 'object') continue
            const c = { ...a }
            if (c.pass !== undefined) {
              const ap = String(c.pass || '')
              if (ap) await engine.setMailPass(ap, String(c.id || ''))
              delete c.pass
            }
            cleaned.push(c)
          }
          patch.sources = { ...patch.sources, mailAccounts: cleaned }
        }
        if (patch.sync && typeof patch.sync === 'object' && (patch.sync.token === '' || patch.sync.token === '••••••••')) delete patch.sync.token
        store.saveSettings(patch)
        store.appendAudit({ type: 'settings_saved' })
        return { settings: await settingsForClient() }
      }
      case 'settings.testMail': {
        const s = store.loadSettings()
        const accountId = String(payload.accountId || '')
        const base = accountId ? ((s.sources.mailAccounts || []).find((a) => a.id === accountId) || {}) : s.sources.mail
        let pass = await engine.getMailPass(accountId)
        const mail = { ...base, ...(payload.mail && typeof payload.mail === 'object' ? payload.mail : {}) }
        if (mail.pass) { pass = String(mail.pass); delete mail.pass }
        mail.enabled = true
        const r = await fetchMail(mail, pass)
        return { ok: r.ok, count: r.items?.length || 0, error: r.error || '' }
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
      case 'tasks.list': return { items: store.loadTasks() }
      case 'tasks.save': {
        const t = payload.task && typeof payload.task === 'object' ? payload.task : payload
        if (!t.title) throw new Error('title 必填')
        const task = { id: t.id || `task-${Date.now()}-${Math.floor(Math.random() * 1e4)}`, title: String(t.title).slice(0, 200), status: ['todo', 'doing', 'waiting', 'review', 'done'].includes(t.status) ? t.status : 'todo', source: String(t.source || 'user'), agent: String(t.agent || ''), nextStep: String(t.nextStep || ''), due: t.due || '', evidence: String(t.evidence || ''), notes: String(t.notes || ''), createdAt: t.createdAt || Date.now(), updatedAt: Date.now() }
        return store.upsertTask(task)
      }
      case 'tasks.remove': { store.removeTask(String(payload.id || '')); return { ok: true } }
      case 'audit.list': return { items: store.loadAudit(Math.min(300, Number(payload.limit) || 100)) }
      case 'llm.test': {
        const r = await engine.llm.complete('用一句中文回复：大总管在线。', { maxTokens: 40 })
        return { ok: true, text: r.text, tokens: r.tokens, provider: r.provider, model: r.model }
      }
      case 'digest.latest': return { digest: store.loadDigests()[0] || null }
      case 'sync.run': { const r = await engine.sync.syncNow(store.loadSettings()); return r }
      case 'sync.status': { const s = store.loadSettings(); const st = store.loadState(); return { enabled: s.sync.enabled, url: s.sync.url, user: s.sync.user, lastSyncAt: st.lastSyncAt || 0 } }
      case 'cred.status': {
        const bili = await engine.getCred('dazongguan.bilibili.cookie')
        const weibo = await engine.getCred('dazongguan.weibo.cookie')
        return { bilibili: !!bili, weibo: !!weibo }
      }
      case 'cred.set': {
        const name = String(payload.name || '')
        if (!['bilibili.cookie', 'weibo.cookie'].includes(name)) throw new Error('unsupported credential name')
        await engine.setCred('dazongguan.' + name, String(payload.value || ''))
        return { ok: true }
      }
      default: throw new Error(`unknown endpoint: ${endpoint}`)
    }
  }

  // ── agent-mesh 派活 ───────────────────────────────────────────────────────
  function meshToken() { try { return JSON.parse(fs.readFileSync('D:/agent-mesh/agents.json', 'utf8')).token || '' } catch { return '' } }
  async function meshFetch(pathname, opts = {}) {
    const base = (process.env.AGENT_MESH_URL || 'http://127.0.0.1:4317').replace(/\/$/, '')
    const token = meshToken() || process.env.AGENT_MESH_TOKEN || ''
    const res = await fetch(base + pathname, {
      method: opts.method || 'GET',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs || 20000),
    })
    const raw = await res.text()
    let data = null
    try { data = JSON.parse(raw) } catch { data = { raw: raw.slice(0, 400) } }
    if (!res.ok) throw new Error('mesh ' + res.status + ': ' + (data && data.error ? data.error : raw.slice(0, 200)))
    return data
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
        if (args.triggerId) {
          const t = store.loadTriggers().find((x) => x.id === args.triggerId)
          if (!t) return { text: '没有这条事件规则' }
          const r = await engine.runTrigger(t, { manual: true })
          return { text: `已运行 ${t.name}：${r.summary}` }
        }
        const r = await engine.runAllNow()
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
      name: 'dazongguan_watch',
      description: '管理自定义事件规则（watch）：add 创建、list 列出、remove 删除。用户说「帮我盯着 X」「每天早上 9 点汇总 Y」时用它创建规则。',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['add', 'list', 'remove'] }, name: { type: 'string' }, keywords: { type: 'array', items: { type: 'string' }, description: '关注关键词（add 用）' }, platform: { type: 'string', description: 'social 平台：weibo/zhihu/bilibili（可选）' }, intervalMinutes: { type: 'number', description: '轮询间隔分钟（可选，默认 30）' }, action_: { type: 'string', description: '动作 A0–A4（可选，默认 A0）' }, id: { type: 'string', description: 'remove 时必填' } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 10000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        const a = args
        if (a.action === 'list') {
          const list = store.loadTriggers()
          return { text: list.map((t) => `${t.id} [${t.kind}${t.builtin ? '/内置' : ''}] ${t.name} — ${t.enabled ? '开' : '关'} · 动作 ${t.action}`).join('\n') || '暂无事件规则' }
        }
        if (a.action === 'remove') {
          if (!a.id) return { text: 'remove 需要 id' }
          const t = store.loadTriggers().find((x) => x.id === a.id)
          if (t?.builtin) return { text: '内置事件不能删除，可以停用' }
          store.removeTrigger(a.id)
          return { text: `已删除 ${a.id}` }
        }
        // add
        const keywords = Array.isArray(a.keywords) ? a.keywords.map(String).filter(Boolean) : []
        const kind = a.platform ? 'social' : 'watch'
        const cur = store.loadTriggers()
        const defAction = store.loadSettings().defaultAction || 'A0'
        const next = sanitizeTrigger({ name: a.name || (keywords.length ? `盯着「${keywords.slice(0, 3).join('、')}」` : '自定义 watch'), kind, params: { keywords, platform: a.platform || '' }, schedule: a.intervalMinutes ? { type: 'interval', minutes: Number(a.intervalMinutes) || 30 } : { type: 'interval', minutes: 30 }, action: ['A0', 'A1', 'A2', 'A3', 'A4'].includes(a.action_) ? a.action_ : defAction, level: 'L1', enabled: true, builtin: false }, { builtin: false, enabled: true })
        next.id = `T-${hashId('t', Date.now() + Math.random()).slice(3, 11)}`
        store.saveTriggers([...cur, next])
        return { text: `已创建事件规则 ${next.id}：${next.name}（${next.kind}，动作 ${next.action}）` }
      },
    },
    {
      name: 'dazongguan_task',
      description: '管理大总管的任务看板（任务总账）：add/list/update/remove。状态 todo/doing/waiting/review/done。',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['add', 'list', 'update', 'remove'] }, id: { type: 'string' }, title: { type: 'string' }, status: { type: 'string', enum: ['todo', 'doing', 'waiting', 'review', 'done'] }, nextStep: { type: 'string' }, due: { type: 'string' }, agent: { type: 'string' }, notes: { type: 'string' } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'list') {
          const list = store.loadTasks()
          if (!list.length) return { text: '任务看板是空的。' }
          return { text: list.map((t) => `${t.id} [${t.status}] ${t.title}${t.nextStep ? ` → ${t.nextStep}` : ''}${t.due ? ` · 截止 ${t.due}` : ''}`).join('\n') }
        }
        if (args.action === 'add') {
          if (!args.title) return { text: 'add 需要 title' }
          const t = store.upsertTask({ id: `task-${Date.now()}-${Math.floor(Math.random() * 1e4)}`, title: args.title, status: args.status || 'todo', source: 'agent', nextStep: args.nextStep || '', due: args.due || '', agent: args.agent || '', notes: args.notes || '' })
          return { text: `已添加任务 ${t.id}：${t.title}` }
        }
        if (args.action === 'update') {
          if (!args.id) return { text: 'update 需要 id' }
          const cur = store.loadTasks().find((t) => t.id === args.id)
          if (!cur) return { text: '没有找到这个任务' }
          const patch = {}
          for (const k of ['title', 'status', 'nextStep', 'due', 'agent', 'notes']) if (args[k] !== undefined) patch[k] = args[k]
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
          lg.overrides = { ...(lg.overrides || {}), [it.id]: args.status }
          store.saveLedger(lg)
          try { const r = syncTasksFromLedger(store.loadTasks(), lg); if (r.changed) store.saveTasks(r.tasks) } catch { /* ignore */ }
          store.appendAudit({ type: 'insight_status_manual', id: it.id, status: it.status, via: 'tool' })
          return { text: `已把「${it.title}」标为 ${args.status}（任务看板已同步）` }
        }
        return { text: '未知 action' }
      },
    },
    {
      name: 'dazongguan_dispatch',
      description: '把任务派给其他 agent（agent-mesh 任务总线）：action=send 发给 opencode / hermes / dsh（跨机写 d70/opencode）；status 查任务进度/结果；agents 看可派活的 agent；tasks 看最近任务。老板的活该由别的 agent 做时用它，不要自己硬做。',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['send', 'status', 'agents', 'tasks'] }, agent: { type: 'string', description: '目标 agent：opencode / hermes / dsh / d70/opencode' }, message: { type: 'string', description: '任务说明（含目录/文件/目标/验收）' }, session: { type: 'string' }, cwd: { type: 'string' }, wait: { type: 'boolean', description: 'true = 等这一轮跑完再返回结果（长任务别用）' }, taskId: { type: 'string' } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 60000, isConcurrencySafe: () => true,
      async execute(args = {}) {
        try {
          if (args.action === 'agents') {
            const d = await meshFetch('/agents')
            const local = (d.agents || []).map((a) => `${a.id}（${a.type}${a.cwd ? '，' + a.cwd : ''}）`).join('、')
            const rem = (d.remotes || []).map((r) => `${r.name || r.id || r.machine || '?'}:${r.online === false ? '离线' : '在线'}`).join('、')
            return { text: `可派活的 agent：${local || '无'}${rem ? `；远端：${rem}` : ''}` }
          }
          if (args.action === 'tasks') {
            const d = await meshFetch('/tasks?limit=10')
            return { text: (d.tasks || []).map((t) => `${t.id} [${t.status}] ${t.agent} · ${String(t.message || '').slice(0, 60)}`).join('\n') || '没有任务' }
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
          return { text: `已派给 ${args.agent}，taskId=${d.taskId}（status=${d.status}）。用 {action:"status", taskId:"${d.taskId}"} 查结果。` }
        } catch (e) { return { text: '派活失败：' + String(e?.message || e) } }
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
      description: '读取或修改大总管设置：兴趣词、每日上限、静默、LLM 预算、动作级别策略、默认动作、投递会话等。',
      parameters: { type: 'object', properties: { interests: { type: 'array', items: { type: 'string' } }, intervalMinutes: { type: 'number' }, dailyLimit: { type: 'number' }, quietEnabled: { type: 'boolean' }, quietStart: { type: 'string' }, quietEnd: { type: 'string' }, analysisRange: { type: 'string', enum: ['all', '7d', '14d', '30d'] }, defaultAction: { type: 'string', enum: ['A0', 'A1', 'A2', 'A3', 'A4'] }, llmBudget: { type: 'number' }, sessionId: { type: 'string' }, levels: { type: 'object' }, enabled: { type: 'boolean' } }, additionalProperties: false },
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
        const s = Object.keys(patch).length ? store.saveSettings(patch) : store.loadSettings()
        return { text: `当前设置：开启=${s.enabled}；间隔 ${s.intervalMinutes} 分钟；每日上限 ${s.dailyLimit || '无限'}；静默 ${s.quiet.enabled ? `${s.quiet.start}–${s.quiet.end}` : '关闭'}；分析范围 ${s.analysisRange}；默认动作 ${s.defaultAction}；LLM 预算 ${s.llm.dailyBudget || '无限'}；级别 ${JSON.stringify(s.levels)}；兴趣：${s.interests.join('、') || '无'}。` }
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
