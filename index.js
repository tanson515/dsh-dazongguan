// dsh-dazongguan — Host half. 大总管：常驻事件引擎 + 来源 + LLM 判断 + 动作 + 面板 RPC + agent 工具。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { meshFetch } from './lib/mesh.js'
import { createToolDependencyManager } from './lib/tool-deps.js'
import { createStore, defaultDataDir, sanitizeTrigger, localDateString, onboardingStageOf } from './lib/store.js'
import { createEngine } from './lib/engine.js'
import { syncTasksFromLedger, buildAgentDirectory, readDshArchivedIds, readArchivedSessionKeys } from './lib/insight.js'
import { hashId } from './lib/sources.js'
import { watchFrequencyLabel } from './lib/watch.js'
import { dispatchBoardCopy } from './lib/plain.js'
import { createBackupService, backupSnapshotSizeLabel } from './lib/backup.js'
import { buildTaskUpdate, buildDispatchLink } from './lib/resume.js'
import { sanitizeProbe, probeLabel, receiptWorkItem, listOpenWorkItems, reconcileRuntimeWorkItems } from './lib/task-runtime.js'
import { finishNightlyReconcile, markNightlyReview, clearNightlyReview, requestNightlyReconcile, decideMissingCandidate, pendingMissingReviews, matchesNightlyRun } from './lib/nightly-reconcile.js'
import { requestOwnerSessionRollover, ownerRolloverStatusLabel, ownerActivationLabel, getOwnerRotation, getOwnerActivation, getOwnerLastRotation, ownerLifecycleIssueText } from './lib/owner-lifecycle-state.js'
import { resolveToolHelpTopic, toolHelpTopicNames } from './lib/tool-help.js'
import { recordSessionNoCard } from './lib/session-discovery.js'
import { planDispatchRoute, recentAgentSessions, formatDispatchSessions, taskCancelPatch, visibleDshSessions } from './lib/dispatch-route.js'
import { dispatchMessageHash } from './lib/dispatch-session-bind.js'
import { compactToolSchemas } from './lib/tool-schema-compact.js'
import { PROGRESS_PINNABLE_FIELDS, consumePendingOwner, PENDING_OWNER_FIELDS, pendingOwnerClearPatch } from './lib/progress.js'
import { taskAdvancePolicy } from './lib/heartbeat.js'
import { prepareDispatchExistingTask, linkedSessionKeys, isTaskClosedByArchivedSession, ARCHIVED_CLOSED_SUMMARY, ARCHIVED_CLOSED_PENDING_NOTICE } from './lib/archived-sessions.js'
import { normalizeCardTaskAction, buildCardTaskActionPatch } from './lib/card-actions.js'
import { buildAgentOnboardingGuide } from './lib/agent-onboarding.js'
import { readMeshReminders, formatMeshReminderLines } from './lib/mesh-observe.js'

export const name = 'dazongguan'

// 面板用台账视图：字段少了会导致「Agent 一览」整块不显示；保留 roster 并只带面板需要的字段
export function clientLedgerView(lg) {
  const x = lg && typeof lg === 'object' ? lg : {}
  return { generatedAt: x.generatedAt || 0, days: x.days || 7, items: x.items || [], sessionCount: x.sessionCount || 0, agents: x.agents || {}, roster: x.roster || null, errors: x.errors || {}, job: x.job || null }
}

// 面板/工具修改单任务推进策略：只改策略字段，不刷新 updatedAt（任务既没有新进展也没有新状态）。
export function applyTaskPolicy(store, id, advancePolicy, via = 'panel') {
  const task = store.loadTasks().find((t) => t.id === id)
  if (!task) throw new Error('没有找到这个任务')
  const ap = String(advancePolicy ?? '')
  if (ap !== '' && !['auto', 'manual', 'observe'].includes(ap)) throw new Error('advancePolicy 只能是 auto / manual / observe，或空字符串跟随默认')
  const patch = { advancePolicy: ap }
  if (task.pendingOwnerSig) {
    // 人工切换策略：先消费待重放消息的指纹并清理 pending，避免切到 manual/observe 后仍被自动改回 doing。
    const consumed = { ...task }
    consumePendingOwner(consumed)
    for (const k of ['liveUserSigs', 'liveUserSig', 'observedUserSig']) if (JSON.stringify(consumed[k]) !== JSON.stringify(task[k])) patch[k] = consumed[k]
    for (const k of PENDING_OWNER_FIELDS) patch[k] = undefined
  }
  const updated = store.patchTask(id, patch, { touch: false })
  store.appendAudit({ type: 'task_policy_changed', taskId: id, title: task.title, from: task.advancePolicy || '', to: ap, via })
  return { ok: true, id, effective: taskAdvancePolicy(updated || { ...task, advancePolicy: ap }, store.loadSettings()) }
}

// 仅显式改状态/正式下一步/策略才作废待重放的老板消息；只改 pinnedFields（包括 pinnedFields:[] 解锁）必须保留 pending 供下次 live 重放。
export function manualTaskEditConsumesPending(args = {}) {
  return ['status', 'nextStep', 'advancePolicy'].some((k) => args?.[k] !== undefined)
}

// 任务工具 update 的统一持久化：upsertTask 会与磁盘旧任务合并，无法删除键；需要清 pending 时再用 patchTask 写 undefined 删除，
// 保留 pending 时则把捕获时间刷新到本次 upsert 的 updatedAt，避免仅改备注/解锁 pin 被误判陈旧。
export function persistTaskUpdate(store, cur, patch, { clearPending = false } = {}) {
  let base = cur
  if (clearPending && cur && cur.pendingOwnerSig) { base = { ...cur }; consumePendingOwner(base) }
  const updated = store.upsertTask({ ...base, ...patch })
  if (clearPending) store.patchTask(cur.id, pendingOwnerClearPatch(), { touch: false })
  else if (updated && updated.pendingOwnerSig) store.patchTask(cur.id, { pendingOwnerAt: Number(updated.updatedAt) || Date.now() }, { touch: false })
  return store.loadTasks().find((t) => t.id === cur.id) || updated
}

// 对话卡片按钮：直接改任务状态（零 LLM、零会话消息）。RPC tasks.cardAction 与测试共用。
export function applyCardTaskAction(store, input = {}, now = Date.now()) {
  const norm = normalizeCardTaskAction(input || {})
  if (!norm.ok) throw new Error(norm.error)
  const action = norm.value
  const cur = store.loadTasks().find((t) => t.id === action.taskId)
  if (!cur) throw new Error('没有找到这个任务（可能已删除）：' + action.taskId)
  if (cur.archived) throw new Error('任务已归档，不能再改状态：' + action.taskId)
  const patch = buildCardTaskActionPatch(cur, action, now)
  if (cur.archivedSessionClosedAt) {
    if (action.status !== 'done') {
      patch.archivedSessionManualOverrideAt = now
      patch.archivedSessionOverrideKeys = linkedSessionKeys(cur)
      patch.archivedSessionPendingConfirm = false
      if (cur.resultSummary === ARCHIVED_CLOSED_SUMMARY || cur.resultSummary === ARCHIVED_CLOSED_PENDING_NOTICE) patch.resultSummary = action.resultSummary || ''
    } else {
      patch.archivedSessionPendingConfirm = undefined
    }
  }
  const updated = persistTaskUpdate(store, cur, patch, { clearPending: true })
  store.appendAudit({
    type: 'task_card_action', taskId: cur.id, title: cur.title, label: action.label,
    fromStatus: cur.status, toStatus: action.status, via: 'card',
    nextStepChanged: String(updated.nextStep || '') !== String(cur.nextStep || ''),
    resultSummaryChanged: String(updated.resultSummary || '') !== String(cur.resultSummary || ''),
  })
  return { ok: true, taskId: updated.id, title: updated.title, status: updated.status, label: action.label }
}

// dazongguan_dispatch action=agents 的返回文本（与 handler 共用，测试直接覆盖真实拼接）。
export function buildAgentsActionText({ meshData = null, meshError = '', directory = '', ledger = {}, tasks = [] } = {}) {
  const d = meshData
  const local = (d?.agents || []).map((a) => `${a.id}（${a.type}${a.cwd ? '，' + a.cwd : ''}）`).join('、')
  const rem = (d?.remotes || []).map((r) => `${r.name || r.id || r.machine || '?'}:${r.online === false ? '离线' : '在线'}`).join('、')
  const live = d
    ? `可派活的 agent（mesh）：${local || '无'}${rem ? `；远端：${rem}` : ''}`
    : `agent-mesh 网关未连接，暂时不能派活：${meshError}\n（下面仍是大总管记下的静态分工和任务归口；请检查随包 agent-mesh 是否加载成功，或在插件管理器单独安装并启用后重试。）`
  const onboarding = buildAgentOnboardingGuide({ meshAgents: d?.agents || [], ledger, tasks })
  const rule = '【派活前核对原会话（防错派）】继续已有任务/项目必须回原负责 agent 的原会话。先查会话：dazongguan_dispatch action=sessions agent=<agent>（agent-mesh 0.3.0+ 原生列 DSH 会话；旧网关回退了解你会话索引列出标题/工作区/id），再带 session 续接；带 existingTaskId 时工具会自动沿用任务记录的原会话。不要不带 session 直接派 dsh（会新建 headless 会话）；同一任务也不得改派给别的 agent。'
  return { text: `${live}\n\n${directory}\n\n${rule}${onboarding ? '\n\n' + onboarding : ''}` }
}

export function apply(ctx, config = {}) {
  const dataDir = config?.dataDir || defaultDataDir()
  const store = createStore(dataDir)
  const backup = createBackupService({ store, dataDir })
  const log = (msg) => { try { ctx.logger?.info?.('dazongguan: ' + msg) } catch { /* ignore */ } }
  const toolDeps = createToolDependencyManager({
    ctx,
    store,
    log,
    audit: (type, data) => { try { store.appendAudit({ type, ...(data || {}) }) } catch { /* ignore */ } },
  })
  void toolDeps.start()
  const engine = createEngine({ ctx, store, backup, toolDeps })
  engine.start()
  ctx.effect(() => () => { engine.stop() })
  ctx.effect(() => () => { toolDeps.dispose() })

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
        const triggers = store.loadTriggers()
        const policySettings = store.loadSettings()
        const tasks = store.loadTasks().map((t) => ({ ...t, effectiveAdvancePolicy: taskAdvancePolicy(t, policySettings) }))
        const sel = engine.llm.resolveModel(store.loadSettings())
        const ledger = clientLedgerView(store.loadLedger())
        const hb = store.loadHabits()
        const habits = { updatedAt: hb.updatedAt || 0, habits: hb.habits || [] }
        const dossiers = store.loadDossiers()
        return { settings, state, triggers, tasks, llm: { provider: sel.provider, model: sel.model }, dataDir, running: engine.getRunning(), ledger, habits, dossiers, watches: store.loadWatches(), suggestions: store.loadSuggestions(), backup: backup.getStatus(store.loadSettings()), experience: engine.experience.getStatus(), maintenance: { settings: settings.maintenance, status: store.loadMaintenance() }, tools: toolDeps.status() }
      }
      case 'run': {
        // 与后台 tick 互斥（并发会重复投递/重复派活/洞察互相覆盖）
        const r = await engine.runManual(payload.triggerId ? String(payload.triggerId) : '')
        if (r?.busy) throw new Error(r.summary || '巡检正在进行中，请稍后再试')
        return r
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
      case 'settings.save': {
        const patch = payload.patch && typeof payload.patch === 'object' ? { ...payload.patch } : {}
        if (patch.sync && typeof patch.sync === 'object' && (patch.sync.token === '' || patch.sync.token === '••••••••')) delete patch.sync.token
        const prevBackup = store.loadSettings().backup || { enabled: false }
        store.saveSettings(patch)
        store.appendAudit({ type: 'settings_saved' })
        const settingsNow = store.loadSettings()
        if (patch.backup && typeof patch.backup === 'object') {
          const turnedOn = prevBackup.enabled !== true && settingsNow.backup?.enabled === true
          backup.kick(settingsNow, Date.now(), { reason: 'settings', force: turnedOn })
        }
        return { settings: await settingsForClient(), backup: backup.getStatus(settingsNow), experience: engine.experience.getStatus(), maintenance: { settings: settingsNow.maintenance, status: store.loadMaintenance() } }
      }
      case 'backup.status': {
        return backup.getStatus(store.loadSettings())
      }
      case 'experience.review': {
        const r = await engine.experience.reviewNow({ force: true, manual: true })
        return { ...r, status: engine.experience.getStatus() }
      }
      case 'maintenance.run': {
        const r = await engine.runMaintenanceNow()
        return { ...r, experience: engine.experience.getStatus(), maintenance: { settings: store.loadSettings().maintenance, status: store.loadMaintenance() } }
      }
      case 'backup.run': {
        const settingsNow = store.loadSettings()
        if (!settingsNow.backup?.enabled) throw new Error('备份开关没有开启：请先在设置里打开「Agent 数据备份」')
        const r = backup.kick(settingsNow, Date.now(), { reason: 'manual', force: true })
        if (r.busy) throw new Error('已经在备份中，请等这次完成')
        store.appendAudit({ type: 'backup_manual_requested' })
        return backup.getStatus(settingsNow)
      }
      case 'backup.restore': {
        return backup.requestRestore({
          snapshotId: String(payload.snapshotId || ''),
          categories: Array.isArray(payload.categories) ? payload.categories : [],
          settings: store.loadSettings(),
          now: Date.now(),
        })
      }
      case 'onboarding.complete': {
        const cur = store.loadSettings()
        if (onboardingStageOf(cur) === 'ready') return { settings: await settingsForClient() }
        const patch = { onboardingDone: true, onboardingStage: 'learning' }
        if (payload.analysisRange) patch.analysisRange = payload.analysisRange
        if (payload.levels && typeof payload.levels === 'object') patch.levels = payload.levels
        store.saveSettings(patch)
        const st = store.loadState()
        st.learningIntroDone = false
        st.learningIntroAt = 0
        st.learningRetryAt = 0
        delete st.learningReportPending
        store.saveState(st)
        store.appendAudit({ type: 'onboarding_started', analysisRange: payload.analysisRange || cur.analysisRange })
        try { await engine.ensureOwnerSession() } catch { /* ignore */ }
        try { await engine.startLearning() } catch { /* ignore */ }
        return { settings: await settingsForClient() }
      }
      case 'tasks.archive': {
        const id = String(payload.id || '')
        const task = store.loadTasks().find((t) => t.id === id)
        if (!task) throw new Error('没有找到这个任务')
        store.upsertTask({ id, archived: true })
        store.appendAudit({ type: 'task_archived', taskId: id, title: task.title })
        return { ok: true, id }
      }
      case 'tasks.policy': {
        return applyTaskPolicy(store, String(payload.id || ''), payload.advancePolicy ?? '', 'panel')
      }
      case 'tasks.cardAction': {
        return applyCardTaskAction(store, payload, Date.now())
      }
      case 'watches.save': {
        const w = payload.watch && typeof payload.watch === 'object' ? payload.watch : payload
        return { watch: engine.proactive.saveWatch(w) }
      }
      case 'watches.remove': {
        if (!payload.id) throw new Error('id 必填')
        return { ok: engine.proactive.removeWatch(String(payload.id)) }
      }
      case 'suggestions.respond': {
        return engine.proactive.respondSuggestion({ id: String(payload.id || ''), decision: String(payload.decision || '') })
      }
      case 'suggestions.resume': return engine.proactive.resumeSuggestions()
      case 'audit.list': return { items: store.loadAudit(Math.min(300, Number(payload.limit) || 100)) }
      case 'llm.test': {
        const r = await engine.llm.complete('用一句中文回复：大总管在线。', { maxTokens: 40 })
        return { ok: true, text: r.text, tokens: r.tokens, provider: r.provider, model: r.model }
      }
      case 'sync.run': { const r = await engine.sync.syncNow(store.loadSettings()); return r }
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
      description: '查看大总管的状态：启用与否、上次巡检、事件记录、用户习惯、LLM 用量、助手只读定时提醒（经 agent-mesh 统一观测，不改动）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: textOut, timeoutMs: 10000, isConcurrencySafe: () => true,
      async execute() {
        const s = store.loadSettings()
        const st = store.loadState()
        const events = store.loadEvents()
        const reminders = await readMeshReminders().catch((e) => ({ disabled: false, ok: false, items: [], errors: [String(e?.message || e)], error: String(e?.message || e) }))
        const fresh = events.filter((x) => x.status === 'new')
        const awaiting = events.filter((x) => x.status === 'awaiting_confirm')
        const last = st.lastRunAt ? new Date(st.lastRunAt).toLocaleString('zh-CN') : '还没跑过'
        const sel = engine.llm.resolveModel(s)
        const hb = store.loadHabits()
        const ah = (hb.habits || []).filter((x) => x.status !== 'retired')
        return { text: [`大总管：${s.enabled ? '已开启' : '已暂停'}；LLM：${sel.provider}/${sel.model}，今日 ${st.llmTokensToday || 0} tokens。`, `上次巡检：${last}${st.lastRunSummary ? `（${st.lastRunSummary}）` : ''}`, `事件记录：未读 ${fresh.length} 条，待确认 ${awaiting.length} 条，共 ${events.length} 条。`, `用户习惯：${ah.length} 条${ah.length ? `（${ah.slice(0, 3).map((x) => x.statement).join('；')}）` : ''}`, fresh.length ? `最近几条：\n${fresh.slice(0, 8).map((x) => `- [${x.kind}] ${x.title}（${x.source}）`).join('\n')}` : '', ...formatMeshReminderLines(reminders)].filter(Boolean).join('\n') }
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
      name: 'dazongguan_backup',
      description: "查看/执行「Agent 数据备份」：action=status|list|run（开关在设置页；首次全量，之后每日增量，旧备份永不自动删）。备份含凭证、目录仅当前用户可访问；一键还原会重启 DSH，只能由老板在设置页勾选确认，不要用本工具触发。详见 dazongguan_help topic=backup。",
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['status', 'list', 'run'], description: 'status=状态，list=备份时间点，run=立即备份' } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 10000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        try {
          if (args.action === 'run') {
            const settingsNow = store.loadSettings()
            if (!settingsNow.backup?.enabled) return { text: '备份开关没开：请老板在设置页打开「Agent 数据备份」，打开后会自动做首次全量。' }
            const r = backup.kick(settingsNow, Date.now(), { reason: 'manual', force: true })
            if (r.busy) return { text: '已经在备份中，请等这次完成。' }
            store.appendAudit({ type: 'backup_manual_requested' })
            return { text: '已开始备份：首次会做全量，之后只存变化。可稍后在设置页看进度/占用；完成后不会自动删旧备份。' }
          }
          const st = backup.getStatus(store.loadSettings())
          if (args.action === 'list') {
            if (!st.snapshots.length) return { text: '还没有备份时间点。' }
            return { text: st.snapshots.map((x) => `- ${new Date(x.createdAt).toLocaleString('zh-CN', { hour12: false })}｜${x.type === 'full' ? '全量' : '增量'}｜${x.fileCount} 个文件｜${backupSnapshotSizeLabel(x)}｜${x.id}`).join('\n') }
          }
          const latest = st.latest
          const lines = [
            `备份开关：${st.enabled ? '已开启' : '已关闭（默认）'}`,
            `存放位置：${st.dir}；每天约 ${st.dailyAt} 做增量，第一次开启立即全量`,
            `占用：约 ${(st.objectBytes / 1048576).toFixed(1)} MB；共 ${st.totalSnapshots} 个时间点，旧备份永不自动删除`,
            st.running && st.progress ? `正在进行：${st.progress.phase} ${st.progress.done || 0}/${st.progress.totalFiles || 0} 个文件` : (st.lastSuccessAt ? `上次成功：${new Date(st.lastSuccessAt).toLocaleString('zh-CN', { hour12: false })}（${st.lastType === 'full' ? '全量' : '增量'}）` : '还没备份过'),
            st.lastError ? `上次失败：${st.lastError}` : '',
            latest ? `最新备份：${new Date(latest.createdAt).toLocaleString('zh-CN', { hour12: false })}（${latest.type === 'full' ? '全量' : '增量'}，${latest.fileCount} 个文件｜${backupSnapshotSizeLabel(latest)}）` : '',
          ].filter(Boolean)
          return { text: lines.join('\n') }
        } catch (e) { return { text: '备份操作失败：' + String(e?.message || e) } }
      },
    },
    {
      name: 'dazongguan_inbox',
      description: '列表大总管的事件记录（未读+待确认；旧收件箱已下线，底层事件仅作去重/投递记录）。可按状态、类型过滤。返回 id 供 ack/confirm 使用。',
      parameters: { type: 'object', properties: { status: { type: 'string', enum: ['open', 'new', 'awaiting_confirm', 'all'], description: 'open=未读+待确认（默认）' }, kind: { type: 'string', description: 'mail/feed/hn/social/insight/task/watch' }, limit: { type: 'number', description: '默认 20，最大 50' } }, additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => true,
      async execute(args = {}) {
        let items = store.loadEvents()
        const status = args.status || 'open'
        if (status === 'open') items = items.filter((x) => x.status === 'new' || x.status === 'awaiting_confirm')
        else if (status !== 'all') items = items.filter((x) => x.status === status)
        if (args.kind) items = items.filter((x) => x.kind === args.kind)
        items = items.slice(0, Math.min(50, Number(args.limit) || 20))
        if (!items.length) return { text: '没有符合条件的事件记录。' }
        return { text: items.map((x) => `#${x.id} [${x.kind}/${x.status}] ${x.title} — ${x.source}${x.url ? `\n  ${x.url}` : ''}\n  ${(x.summary || '').slice(0, 160)}`).join('\n') }
      },
    },
    {
      name: 'dazongguan_ack',
      description: '把一条大总管事件记录标记为已读/忽略/完成（read/dismissed/done），或恢复未读（new）。',
      parameters: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string', enum: ['new', 'read', 'dismissed', 'done'] } }, required: ['id', 'status'], additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        const r = store.updateEvent(String(args.id || ''), { status: String(args.status || 'read') })
        return { text: r ? `已把 ${r.id} 标记为 ${r.status}` : '没有找到这条事件' }
      },
    },
    {
      name: 'dazongguan_confirm',
      description: '确认执行一条 awaiting_confirm 的事件记录（会按事件配置的动作投递会话 / 新建会话 / 通知等）。',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      output: textOut, timeoutMs: 60000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        const r = await engine.confirmEvent(String(args.id || ''))
        return { text: r.ok ? `已确认并执行（${r.event?.delivery || '完成'}）` : `确认失败：${r.error || ''}` }
      },
    },
    {
      name: 'dazongguan_dossier',
      description: "管理任务档案：action=get|write|list。write 必填 origin 初衷/requirements 需求/design 设计/changes 变动，可带 criteria/sources/时间节点（字段见参数）。先调研证据再写；档案直接显示给老板，四节必须说人话：先白话讲清为什么做/做什么/到哪一步，技术词当场解释，日志/路径/代码词放出处或标为技术细节。详见 dazongguan_help topic=dossier。",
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
      description: "管理任务看板：action=add|list|update|archive|remove|no_card；状态 todo/doing/waiting/review/paused/done。paused 写 resumeWhen，暂停期不催不派活；心跳实测后用 update 带 resumeCheckNote，满足则改 doing 回原会话续跑；可设 resumeProbe/resumeEveryMinutes、doneProbe 自动处理。add/update 可带 sessionId/sessionIds 关联原会话（今日会话发现里逐项处置、立卡或并入已有任务时带上，进度同步才会持续更新这张卡）。no_card 用于今日会话发现里核实“不立卡”的会话：带 sessionId 和 reason，登记后不再每小时重复当未关联任务催，原因进审计。title/nextStep/notes 会直接显示给老板，必须说人话；pinnedFields 可锁定 status/nextStep，不被自动实况回流覆盖（传 [] 解锁）；advancePolicy 可设 auto/manual/observe；默认等用户手动（manual），只有显式 auto 或大总管已派出的 dispatch 任务才自动推进；完整字段/规则见 dazongguan_help topic=task。",
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['add', 'list', 'update', 'archive', 'remove', 'no_card'] }, id: { type: 'string' }, title: { type: 'string' }, status: { type: 'string', enum: ['todo', 'doing', 'waiting', 'review', 'paused', 'done'] }, nextStep: { type: 'string' }, due: { type: 'string', description: '截止/计划完成时间' }, nextAt: { type: 'string', description: '下一节点时间' }, nextNode: { type: 'string', description: '下一节点做什么' }, startedAt: { type: 'string', description: '开始时间' }, resumeWhen: { type: 'string', description: '暂停时的恢复条件（如：等朋友复测结果 / 等摄像头到货 / 等老板指示）' }, resumeCheckNote: { type: 'string', description: '心跳复查暂停任务后的实测事实（说人话，≤200字）：满足写已核实并恢复；未满足写还缺什么/等谁。update 传了会自动记复查时间；paused→doing 自动记恢复时间' }, resumeProbe: { type: 'object', description: '结构化恢复探针（可选）。{kind:"pythonModules",modules:[...]} 检查 Python 模块可导入；{kind:"http",url:"http://127.0.0.1:..."} 只允许本机；{kind:"tcp",host:"127.0.0.1",port:1234}；{kind:"file",path:"D:/..."}；{kind:"manual",question:"..."} 到点生成人工核查工作单。设 resumeEveryMinutes 周期（默认60）。运行时会自动判 met→doing，不靠模型猜；null 清除' }, resumeEveryMinutes: { type: 'number', description: '结构化探针检查周期（分钟，5–10080，默认60）' }, resumeNextStep: { type: 'string', description: '探针命中恢复为 doing 后写入的下一步（说清谁做什么）' }, doneProbe: { type: 'object', description: '结构化完成验收探针（可选，机器可判：pythonModules/http/tcp/file，不接受 manual；人工验收请用 status=review）。任务标 done 后运行时自动验收；不通过自动重开 doing 并派回原会话修复；null 清除' }, sessionId: { type: 'string', description: '关联的会话 id（今日会话发现里给的原会话 id；给新会话立卡或并入已有任务时带上，进度同步会持续更新这张卡）' }, sessionIds: { type: 'array', items: { type: 'string' }, description: '关联的多个会话 id（可选）' }, reason: { type: 'string', description: 'no_card 时必填：不立卡的原因（说人话，会进审计）' }, pinnedFields: { type: 'array', items: { type: 'string', enum: ['status', 'nextStep'] }, description: '人工锁定字段（可选）：数组元素 status/nextStep，自动回流不覆盖；传 [] 解锁' }, advancePolicy: { type: 'string', enum: ['auto', 'manual', 'observe'], description: '推进策略（可选；不设跟随全局默认 manual，dispatch 任务默认 auto）：auto=允许大总管在任务无新活动且需推进时自动考虑推进；manual=等用户手动推进，不自动推/不小时催；observe=只采集实况，不提醒不推进' }, agent: { type: 'string' }, notes: { type: 'string' } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'list') {
          const list = store.loadTasks().filter((t) => !t.archived)
          if (!list.length) return { text: '任务看板是空的。' }
          return { text: list.map((t) => `${t.id} [${t.status}] ${t.title}${t.agent ? ` [${t.agent}]` : ''}${t.nextStep ? ` → ${t.nextStep}` : ''}${t.observedResult ? ` · 实况：${t.observedResult}${t.observedAt ? `（${new Date(Number(t.observedAt)).toLocaleString('zh-CN', { hour12: false })}）` : ''}` : ''}${t.observedNextStep && t.observedNextStep !== t.nextStep ? ` · 实况建议下一步：${t.observedNextStep}` : ''}${Array.isArray(t.pinnedFields) && t.pinnedFields.length ? ` · 锁定字段：${t.pinnedFields.join(',')}` : ''}${t.syncConflict ? (t.syncConflict.ambiguous ? ' · 看板待核实：同一会话关联多个活跃任务' : ` · 锁定冲突待确认：${(t.syncConflict.fields || []).join(',')}`) : ''} · 推进策略 ${taskAdvancePolicy(t, store.loadSettings())}${t.advancePolicy ? '' : '（默认）'}${t.liveTurnState ? ` · 回合 ${t.liveTurnState}` : ''}${t.startedAt ? ` · 起 ${t.startedAt}` : ''}${t.nextAt ? ` · 节点 ${t.nextAt} ${t.nextNode || ''}` : ''}${t.due ? ` · 截止 ${t.due}` : ''}${t.resumeWhen ? ` · 恢复条件 ${t.resumeWhen}` : ''}${t.resumeCheckedAt ? ` · 上次复查 ${new Date(Number(t.resumeCheckedAt)).toLocaleString('zh-CN', { hour12: false })}${t.resumeCheckNote ? `（${t.resumeCheckNote}）` : ''}` : ''}${t.resumeProbe ? ` · 自动探针：${probeLabel(t.resumeProbe)}（每 ${Number(t.resumeEveryMinutes) || 60} 分钟，上次 ${t.resumeCheckState || '未查'}）` : ''}${t.doneProbe ? ` · 完成验收探针：${probeLabel(t.doneProbe)}` : ''}${t.reviewNeeded ? ` · 【待老板核对：${t.reviewNote || '盘点疑点'}】` : ''}${t.sessionId ? ` · 会话 ${t.sessionId}` : ''}`).join('\n') }
        }
        if (args.action === 'no_card') {
          const r = recordSessionNoCard(store, { sessionId: args.sessionId || '', sessionIds: args.sessionIds || [], reason: args.reason || '', now: Date.now() })
          if (!r.ok) return { text: '登记不立卡失败：' + r.error + '。用今日会话发现里给的会话 id 和具体原因。' }
          return { text: `已登记不立卡（${r.marked.length} 个会话）：${r.marked.map((x) => x.id).join('、')}。原因：${args.reason}。之后不再按未关联任务每小时重复催，原因已写入审计 session_discovery_no_card。` }
        }
        const OK_ST = ['todo', 'doing', 'waiting', 'review', 'paused', 'done']
        if (args.status !== undefined && !OK_ST.includes(args.status)) return { text: 'status 只能是 ' + OK_ST.join(' / ') }
        const cleanPinned = (v) => Array.isArray(v) ? [...new Set(v.map(String).filter((x) => PROGRESS_PINNABLE_FIELDS.includes(x)))] : []
        if (args.advancePolicy !== undefined && !['auto', 'manual', 'observe'].includes(String(args.advancePolicy))) return { text: 'advancePolicy 只能是 auto / manual / observe' }
        if (args.action === 'add') {
          if (!args.title) return { text: 'add 需要 title' }
          const add = { id: `task-${Date.now()}-${Math.floor(Math.random() * 1e4)}`, title: args.title, status: args.status || 'todo', source: 'agent', nextStep: args.nextStep || '', due: args.due || '', nextAt: args.nextAt || '', nextNode: args.nextNode || '', startedAt: args.startedAt || '', resumeWhen: args.resumeWhen || '', agent: args.agent || '', notes: args.notes || '', sessionId: String(args.sessionId || '').trim(), ...(Array.isArray(args.sessionIds) ? { sessionIds: args.sessionIds.map(String).filter(Boolean).slice(0, 30) } : {}) }
          add.statusChangedAt = Date.now()
          if (args.pinnedFields !== undefined) add.pinnedFields = cleanPinned(args.pinnedFields)
          if (args.advancePolicy !== undefined) add.advancePolicy = String(args.advancePolicy)
          if (args.resumeProbe !== undefined && args.resumeProbe !== null) {
            const p = sanitizeProbe(args.resumeProbe)
            if (!p) return { text: 'resumeProbe 不合法：只支持 pythonModules/http/tcp/file/manual（http/tcp 限本机只读探针）。' }
            add.resumeProbe = p
          }
          if (args.doneProbe !== undefined && args.doneProbe !== null) {
            const p = sanitizeProbe(args.doneProbe)
            if (!p) return { text: 'doneProbe 不合法：只支持机器可判的 pythonModules/http/tcp/file（不接受 manual）。' }
            if (p.kind === 'manual') return { text: 'doneProbe 必须是机器可判的自动验收探针（pythonModules/http/tcp/file）；需要老板人工验收请把 status 设为 review，不要用 manual 做 doneProbe。' }
            add.doneProbe = p
          }
          if (args.resumeEveryMinutes !== undefined) {
            const n = Number(args.resumeEveryMinutes)
            if (!Number.isFinite(n) || n < 5 || n > 10080) return { text: 'resumeEveryMinutes 必须是 5–10080 分钟' }
            add.resumeEveryMinutes = Math.round(n)
          }
          if (args.resumeNextStep !== undefined) add.resumeNextStep = String(args.resumeNextStep).slice(0, 300)
          const t = store.upsertTask(add)
          return { text: `已添加任务 ${t.id}：${t.title}` }
        }
        if (args.action === 'update') {
          if (!args.id) return { text: 'update 需要 id' }
          const cur = store.loadTasks().find((t) => t.id === args.id)
          if (!cur) return { text: '没有找到这个任务' }
          const patch = {}
          for (const k of ['title', 'status', 'nextStep', 'due', 'nextAt', 'nextNode', 'startedAt', 'resumeWhen', 'agent', 'notes', 'sessionId']) if (args[k] !== undefined) patch[k] = args[k]
          if (args.sessionIds !== undefined) patch.sessionIds = Array.isArray(args.sessionIds) ? args.sessionIds.map(String).filter(Boolean).slice(0, 30) : []
          if (args.pinnedFields !== undefined) { patch.pinnedFields = cleanPinned(args.pinnedFields); patch.syncConflict = '' }
          if (args.advancePolicy !== undefined) patch.advancePolicy = String(args.advancePolicy)
          if (cur.reviewNeeded) Object.assign(patch, { reviewNeeded: false, reviewNote: '', reviewFlaggedAt: 0, reviewClearedAt: Date.now() })
          let probeChanged = false
          if (args.resumeProbe !== undefined) {
            if (args.resumeProbe === null) { patch.resumeProbe = null; patch.resumeNextCheckAt = 0; patch.resumeCheckState = '' }
            else {
              const p = sanitizeProbe(args.resumeProbe)
              if (!p) return { text: 'resumeProbe 不合法：只支持 pythonModules/http/tcp/file/manual；http/tcp 探针只允许本机地址，file 必须是绝对路径。' }
              patch.resumeProbe = p; patch.resumeNextCheckAt = 0; patch.resumeCheckState = ''
            }
            probeChanged = true
          }
          if (args.doneProbe !== undefined) {
            if (args.doneProbe === null) patch.doneProbe = null
            else {
              const p = sanitizeProbe(args.doneProbe)
              if (!p) return { text: 'doneProbe 不合法：只支持机器可判的 pythonModules/http/tcp/file（不接受 manual）。' }
              if (p.kind === 'manual') return { text: 'doneProbe 不能是 manual（人工验收请用 status=review）；自动验收只支持 pythonModules/http/tcp/file。' }
              patch.doneProbe = p
            }
            probeChanged = true
          }
          if (args.resumeEveryMinutes !== undefined) {
            const n = Number(args.resumeEveryMinutes)
            if (!Number.isFinite(n) || n < 5 || n > 10080) return { text: 'resumeEveryMinutes 必须是 5–10080 分钟' }
            patch.resumeEveryMinutes = Math.round(n)
          }
          if (args.resumeNextStep !== undefined) patch.resumeNextStep = String(args.resumeNextStep).slice(0, 300)
          const rr = buildTaskUpdate(cur, args, Date.now())
          Object.assign(patch, rr.patch)
          // 人工显式改状态/下一步/策略时，作废阻塞期间保留的待重放老板消息并消费其指纹，避免下一 tick 覆盖人工决定。
          // 仅改 pinnedFields（尤其 pinnedFields:[] 解锁）必须保留 pending，让下一次实时 tick 正常重放被挡下的老板消息。
          const manualBoardEdit = manualTaskEditConsumesPending(args)
          if (manualBoardEdit) consumePendingOwner(cur)
          const nextStatus = patch.status !== undefined ? patch.status : (rr.patch && rr.patch.status !== undefined ? rr.patch.status : cur.status)
          if (nextStatus !== cur.status) patch.statusChangedAt = Date.now()
          // 老板显式改状态：非 done 视为人工重开（记录当时关联会话快照，后续新会话归档仍可再次收尾）；改成 done 清除待确认标记。
          let reopenAudit = null
          if (cur.archivedSessionClosedAt && args.status !== undefined) {
            // 只有当前仍真正处于归档关闭/待确认态才写重开快照；已重开任务后续工作期间改状态不得刷新/扩大快照，否则新会话归档后会被永久豁免。
            if (nextStatus !== 'done' && isTaskClosedByArchivedSession(cur)) {
              patch.archivedSessionManualOverrideAt = Date.now()
              patch.archivedSessionOverrideKeys = linkedSessionKeys(cur)
              patch.archivedSessionPendingConfirm = false
              if (cur.resultSummary === ARCHIVED_CLOSED_SUMMARY || cur.resultSummary === ARCHIVED_CLOSED_PENDING_NOTICE) patch.resultSummary = ''
              reopenAudit = { type: 'task_archive_reopened_manually', taskId: cur.id, via: 'task_update', fromStatus: cur.status, toStatus: nextStatus }
            } else if (nextStatus === 'done') {
              patch.archivedSessionPendingConfirm = undefined
              const pinnedNext = Array.isArray(cur.pinnedFields) && cur.pinnedFields.includes('nextStep')
              if (!pinnedNext && cur.nextStep === ARCHIVED_CLOSED_PENDING_NOTICE && patch.nextStep === undefined) patch.nextStep = ''
              if (cur.resultSummary === ARCHIVED_CLOSED_PENDING_NOTICE && patch.resultSummary === undefined) patch.resultSummary = ARCHIVED_CLOSED_SUMMARY
            }
          }
          const updated = persistTaskUpdate(store, cur, patch, { clearPending: manualBoardEdit })
          if (rr.audit) store.appendAudit(rr.audit)
          if (reopenAudit) store.appendAudit(reopenAudit)
          if (cur.reviewNeeded) store.appendAudit({ type: 'task_review_cleared', taskId: cur.id, via: 'task_update' })
          if (probeChanged) store.appendAudit({ type: 'task_probe_set', taskId: cur.id, hasResumeProbe: !!updated.resumeProbe, hasDoneProbe: !!updated.doneProbe })
          if (cur.status === 'paused' && updated.status === 'doing') {
            return { text: `已更新任务 ${args.id}：已记复查并恢复为 doing。下一步按派活铁律回原 agent 原会话续跑（dazongguan_dispatch send 带 existingTaskId=${cur.id}）；若原会话已在推进就只核对，不重复派。` }
          }
          return { text: `已更新任务 ${args.id}${rr.audit ? '（已记复查）' : ''}` }
        }
        if (args.action === 'remove') {
          if (!args.id) return { text: 'remove 需要 id' }
          store.removeTask(args.id)
          reconcileRuntimeWorkItems(store)
          return { text: `已删除任务 ${args.id}` }
        }
        if (args.action === 'archive') {
          if (!args.id) return { text: 'archive 需要 id' }
          const cur = store.loadTasks().find((t) => t.id === args.id)
          if (!cur) return { text: '没有找到这个任务' }
          store.upsertTask({ id: cur.id, archived: true })
          reconcileRuntimeWorkItems(store)
          store.appendAudit({ type: 'task_archived', taskId: cur.id, title: cur.title, via: 'tool' })
          return { text: `已归档任务 ${cur.id}：${cur.title}` }
        }
        return { text: '未知 action' }
      },
    },
    {
      name: 'dazongguan_work',
      description: "任务运行时工作单：action=list 看待处理工作单；收到【任务运行时工作单】后每张必须实际处理并 action=receipt（id、outcome=done|blocked、summary 白话说清做了什么/卡在哪）。不回执会一直挂着并被重新催办。",
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'receipt'] }, id: { type: 'string', description: '工作单 id（list 或 E2 prompt 可见）' }, outcome: { type: 'string', enum: ['done', 'blocked'], description: 'done=已处理并交出结果；blocked=确实做不了/被阻塞' }, summary: { type: 'string', description: '回执事实（说人话，≤300字）：做了什么/谁在推进，或卡在哪、下一步等谁' } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'list') {
          const items = listOpenWorkItems(store)
          if (!items.length) return { text: '没有待处理的工作单。' }
          return { text: items.map((x) => `${x.id} [${x.kind}] task=${x.taskId || '—'}｜${x.title}｜已催 ${x.dispatchCount || 0} 次｜${x.instruction}`).join('\n') }
        }
        if (args.action === 'receipt') {
          const r = receiptWorkItem(store, args.id, args.outcome, args.summary)
          if (!r.ok) return { text: r.error }
          return { text: `工作单 ${args.id} 已回执 ${args.outcome}。${args.outcome === 'blocked' ? '请确认已把任务改回 paused 并写清 resumeCheckNote/恢复条件。' : '结果已记录。'}` }
        }
        return { text: 'action 只能是 list 或 receipt' }
      },
    },
    {
      name: 'dazongguan_reconcile',
      description: "每晚任务盘点：action=status|trigger|mark_review|clear_review|missing_added|missing_ignore|missing_review|finish。收到【每晚状态盘点】后核对完全部任务和漏项必须 finish（runId=<本轮id>、summary），否则冻结到超时；除 status/trigger 和盘后补记 missing_added，写动作必须带本轮 runId。详见 dazongguan_help topic=reconcile。",
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['status', 'trigger', 'mark_review', 'clear_review', 'missing_added', 'missing_ignore', 'missing_review', 'finish'] }, runId: { type: 'string', description: '本轮盘点提示中的 runId（mark_review/clear_review/missing_*/finish 必需；盘后补记 missing_added 可免）' }, taskId: { type: 'string', description: 'mark_review / clear_review 的任务 id；missing_added 必填刚补回的任务 id（需未归档且存在）' }, candidateId: { type: 'string', description: 'missing_added / missing_ignore / missing_review 的漏项候选 candidateId' }, note: { type: 'string', description: '待核对原因/忽略依据/补回证据/核实说明（说人话，≤300字）' }, summary: { type: 'string', description: 'finish 时必填：共核对几条、纠正几条、待核对几条、漏项候选怎么处理、其余无变化' } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'status') {
          const st = store.loadState(); const r = st.nightlyReconcile
          const pending = pendingMissingReviews(store.loadTasks(), store.loadLedger(), store.loadDossiers(), st.reconcileMissing || {})
          const miss = pending.length ? `｜疑似漏项待老板核对 ${pending.length} 条：` + pending.map((c) => `${c.candidateId}（${c.title}：${c.reviewNote}）`).join('；') : ''
          if (!r) return { text: '还没有每晚盘点记录。' + miss }
          return { text: `${r.date || ''}｜${r.status}｜开始 ${r.startedAt ? new Date(Number(r.startedAt)).toLocaleString('zh-CN', { hour12: false }) : '—'}${r.status === 'running' && r.deadlineAt ? `｜截止 ${new Date(Number(r.deadlineAt)).toLocaleString('zh-CN', { hour12: false })}` : ''}${r.summary ? `｜${r.summary}` : ''}${miss}` }
        }
        if (args.action === 'trigger') {
          const r = requestNightlyReconcile(store, Date.now())
          if (!r.ok) return { text: r.error }
          return { text: '已请求立即进行一轮任务状态盘点：下一个调度节拍（约30秒内）会发给大总管并短暂冻结自动动作，结束后自动解冻。' }
        }
        if (args.action === 'mark_review') {
          const st = store.loadState(); const nr = st.nightlyReconcile
          if (!nr || nr.status !== 'running') return { text: '当前没有进行中的每晚盘点，不能标记待核对。' }
          if (!matchesNightlyRun(st, args.runId)) return { text: 'runId 缺失或不属于当前盘点轮（这可能是已超时旧轮的迟到操作）；请用本轮提示里的 runId，状态未改。' }
          const r = markNightlyReview(store, args.taskId, args.note)
          if (!r.ok) return { text: r.error }
          return { text: `已标为待老板核对：${args.taskId}（未改任务状态）。` }
        }
        if (args.action === 'clear_review') {
          const st = store.loadState(); const nr = st.nightlyReconcile
          if (!nr || nr.status !== 'running') return { text: '当前没有进行中的每晚盘点，不能用 clear_review；平时核实可走 dazongguan_task update 自动清标记。' }
          if (!matchesNightlyRun(st, args.runId)) return { text: 'runId 缺失或不属于当前盘点轮；状态未改。' }
          const r = clearNightlyReview(store, args.taskId, args.note)
          if (!r.ok) return { text: r.error }
          return { text: `已清除待核对标记：${args.taskId}。` }
        }
        if (args.action === 'missing_added' || args.action === 'missing_ignore' || args.action === 'missing_review') {
          const st = store.loadState(); const nr = st.nightlyReconcile
          const lateAdded = args.action === 'missing_added' && (!nr || nr.status !== 'running')
          if (!lateAdded) {
            if (!nr || nr.status !== 'running') return { text: '当前没有进行中的每晚盘点，不能处理漏项候选。' }
            if (!matchesNightlyRun(st, args.runId)) return { text: 'runId 缺失或不属于当前盘点轮（这可能是已超时旧轮的迟到操作）；漏项状态未改。' }
          }
          const decision = args.action === 'missing_ignore' ? 'ignore' : (args.action === 'missing_added' ? 'added' : 'need_boss')
          const r = decideMissingCandidate(store, args.candidateId, decision, args.note, Date.now(), args.taskId)
          if (!r.ok) return { text: r.error }
          return { text: decision === 'ignore' ? `已记录漏项候选不是有效任务：${args.candidateId}（同线索资料未更新时不再反复列出）。` : (decision === 'added' ? `已记录漏项线索补回任务：${args.candidateId} → ${args.taskId}（该任务还在看板时不再重复列；任务再丢会重冒）。` : `已标为疑似看板漏项待老板核对：${args.candidateId}（未新建任务、未改看板）。`) }
        }
        if (args.action === 'finish') {
          const st = store.loadState(); const nr = st.nightlyReconcile
          if (!nr || nr.status !== 'running') return { text: '当前没有进行中的每晚盘点（可能已结束或已超时），不能再次 finish。' }
          if (!matchesNightlyRun(st, args.runId)) return { text: 'runId 缺失或不属于当前盘点轮（这可能是已超时旧轮的迟到 finish）；本轮冻结保持，请本轮用正确 runId。' }
          const r = finishNightlyReconcile(store, args.summary, Date.now())
          if (!r.ok) return { text: r.error }
          return { text: `每晚任务盘点已结束并解除冻结；下一 tick 自动恢复巡检与备份。${r.rec.summary ? '记录：' + r.rec.summary : ''}` }
        }
        return { text: 'action 只能是 status / trigger / mark_review / clear_review / missing_added / missing_ignore / missing_review / finish' }
      },
    },
    {
      name: 'dazongguan_session',
      description: "同一个大总管换一个干净的工作会话（不是换人）：action=rotate 请求（当前轮结束后新建并带入口头线索，切换后立刻巡检，旧会话归档）；action=status 看当前切换/上次结果。旧会话太长/上下文压力大或老板说换会话时用。详见 dazongguan_help topic=session。",
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['status', 'rotate'] }, reason: { type: 'string', description: '可选：为什么需要换会话（默认由老板要求）' } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        const st = store.loadState()
        if (args.action === 'status') {
          const r = getOwnerRotation(st); const last = getOwnerLastRotation(st)
          const act = getOwnerActivation(st)
          const issue = ownerLifecycleIssueText(st)
          const issueText = issue ? `\n需要留意：${issue}` : ''
          const lastText = last ? `上次换会话：${new Date(Number(last.at)).toLocaleString('zh-CN', { hour12: false })}｜${last.fromSessionId || '—'} → ${last.toSessionId || '—'}｜原因 ${last.reason || 'manual'}` : '还没有换过新会话。'
          const actText = act ? `｜正在${ownerActivationLabel(act.kind)}（新会话 ${act.candidateSessionId || '—'}）` : ''
          if (r) {
            return { text: `换会话状态：${ownerRolloverStatusLabel(r.status)}${actText}${r.error ? '｜' + r.error : ''}｜请求时间 ${new Date(Number(r.requestedAt)).toLocaleString('zh-CN', { hour12: false })}｜原因 ${r.reason || 'manual'}｜旧会话 ${r.fromSessionId || '—'}。${lastText}${issueText}` }
          }
          return { text: `当前没有待执行的换会话请求。${actText ? actText.replace(/^｜/, '') + '。' : ''}${lastText}${issueText}` }
        }
        if (args.action === 'rotate') {
          const r = requestOwnerSessionRollover(store, { reason: String(args.reason || '老板要求换新会话'), force: true, requestedBy: 'owner' })
          if (!r.ok) return { text: r.error }
          return { text: '已经安排好：这轮回复结束后，系统会自动开一个名为「大总管」的新会话，还是同一个大总管，只是换个干净的工作上下文；新会话会按需读任务、档案和了解我，并带上旧聊天里未落盘的口头小事线索（只是提醒、需核实），切换后立即巡检一次。就绪后请老板切到新的「大总管」会话继续。' }
        }
        return { text: 'action 只能是 status 或 rotate' }
      },
    },
    {
      name: 'dazongguan_insight',
      description: "查看/修改「了解你」工作台账：list 列出工作项（状态/摘要/下一步）；setStatus 改工作项状态（continue=继续推进 / waiting=等待中 / done=已完成）并同步任务看板。",
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'setStatus'] }, id: { type: 'string', description: '工作项 id（list 里可见）' }, status: { type: 'string', enum: ['continue', 'waiting', 'done'] } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'list') {
          const lg = store.loadLedger()
          const items = lg.items || []
          if (!items.length) return { text: '了解你台账还是空的（了解你还没跑完）。' }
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
          let reopenAudit = null
          try {
            const r = syncTasksFromLedger(store.loadTasks(), lg)
            const tk = r.tasks.find((x) => x.insightId === it.id)
            if (tk) {
              const beforeTk = JSON.stringify(tk)
              consumePendingOwner(tk)
              const mapSt = args.status === 'done' ? 'done' : args.status === 'waiting' ? 'waiting' : 'doing'
              if (tk.archivedSessionClosedAt && mapSt !== 'done' && isTaskClosedByArchivedSession(tk)) {
                tk.archivedSessionManualOverrideAt = Date.now()
                tk.archivedSessionOverrideKeys = linkedSessionKeys(tk)
                tk.archivedSessionPendingConfirm = false
                if (tk.resultSummary === ARCHIVED_CLOSED_SUMMARY || tk.resultSummary === ARCHIVED_CLOSED_PENDING_NOTICE) tk.resultSummary = ''
                reopenAudit = { type: 'task_archive_reopened_manually', taskId: tk.id || ('task-insight-' + String(it.id || '').replace(/^wi:/, '')), via: 'insight_setStatus', fromStatus: tk.status, toStatus: mapSt }
              }
              if (mapSt === 'done') {
                delete tk.archivedSessionPendingConfirm
                const pinnedNext = Array.isArray(tk.pinnedFields) && tk.pinnedFields.includes('nextStep')
                if (!pinnedNext && tk.nextStep === ARCHIVED_CLOSED_PENDING_NOTICE) tk.nextStep = ''
                if (tk.resultSummary === ARCHIVED_CLOSED_PENDING_NOTICE) tk.resultSummary = ARCHIVED_CLOSED_SUMMARY
              }
              if (tk.status !== mapSt) { tk.status = mapSt; tk.updatedAt = Date.now(); tk.statusChangedAt = tk.updatedAt }
              if (JSON.stringify(tk) !== beforeTk) r.changed += 1
            }
            if (r.changed) store.saveTasks(r.tasks)
            if (reopenAudit) store.appendAudit(reopenAudit)
          } catch { /* ignore */ }
          store.appendAudit({ type: 'insight_status_manual', id: it.id, status: it.status, via: 'tool' })
          return { text: `已把「${it.title}」标为 ${args.status}（任务看板已同步）` }
        }
        return { text: '未知 action' }
      },
    },
    {
      name: 'dazongguan_dispatch',
      description: "派活/续接给其他 agent（agent-mesh）：action=send（agent=opencode/hermes/dsh/antigravity/antigravity-desktop/workbuddy-desktop/workbuddy/d70/opencode；workbuddy-desktop=推荐的真实桌面会话，workbuddy=CLI headless；带 session 续接原会话，明确要新开会话才传 newSession:true；d70 跨机）；另有 sessions/status/agents/tasks/cancel。action=cancel taskId=<mesh任务id或带meshTaskId的本地任务id> 可取消运行中的本地 headless 派活任务（需 agent-mesh 0.3.0+；只支持其启动的本地 headless 子进程任务，不支持桌面 IPC 注入/opencode/antigravity-desktop；旧版网关会明确报不支持）。action=sessions agent=dsh 优先用 agent-mesh 0.3.0+ 原生会话列表，旧网关自动回退了解你索引。续接优先：同一任务先回原负责 agent 原会话；带 existingTaskId 时工具会自动沿用任务记录的原会话（dispatchSession/sessionId/sessionIds/sessionKeys），传错 session 或改派其他 agent 会被拒绝；dsh 不带 session 默认拒绝——先 action=sessions agent=dsh 查原维护/负责会话，再带 session；确需新开会话（仅原会话过长/不可用）必须显式 newSession:true 并带 cwd、message 附总结/目录/已有文档。reply 会明确写明“续接原会话 X”还是“⚠ 新建会话（不是续接）”；显式新开会话的 id 由跟踪自动回写任务（DSH headless 按时间+cwd+首条消息 hash 认领日志）。send 必须带 taskTitle（≤30字说人话）和 taskSummary（一两句白话），message 只给执行 agent 技术说明，别把原文铺到看板；完整目标/规则见 dazongguan_help topic=dispatch。未启用 mesh 会自动加载；网关不可用不算派活成功。",
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['send', 'status', 'agents', 'tasks', 'sessions', 'cancel'] }, agent: { type: 'string', description: '目标 agent：opencode / hermes / dsh / antigravity / antigravity-desktop / workbuddy-desktop（推荐桌面会话）/ workbuddy（CLI headless）/ d70/opencode' }, message: { type: 'string', description: '任务说明（含目录/文件/目标/验收）' }, taskTitle: { type: 'string', description: '要显示在任务页的标题（必须说人话：≤30字，写清做什么，不堆技术指令/代码/编号）' }, taskSummary: { type: 'string', description: '要显示在任务页的备注（一两句大白话：做什么/当前到哪一步/要不要老板做什么）' }, session: { type: 'string' }, cwd: { type: 'string' }, wait: { type: 'boolean', description: 'true = 等这一轮跑完再返回结果（长任务别用）' }, newSession: { type: 'boolean', description: '仅原负责 agent 的原会话过长/不可用时显式新开会话：传 true 且不要传 session；dsh 还必须带 cwd；message 附交接总结/目录/已有文档。默认 false（优先续接原会话/由工具自动沿用）；新开会话的 id 会由任务跟踪自动回写' }, taskId: { type: 'string' }, existingTaskId: { type: 'string', description: '续接/恢复已有看板任务时传该任务 id：不新建派活卡片，把 mesh 任务关联回原任务并保持 doing，结果自动跟踪' } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 60000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        try {
          if (args.action === 'agents') {
            let d = null
            let meshError = ''
            try { d = await meshFetch('/agents') } catch (e) { d = null; meshError = String(e?.message || e) }
            const ledgerNow = store.loadLedger(); const tasksNow = store.loadTasks(); const dir = buildAgentDirectory(ledgerNow, tasksNow, Date.now())
            return buildAgentsActionText({ meshData: d, meshError, directory: dir, ledger: ledgerNow, tasks: tasksNow })
          }
          if (args.action === 'tasks') {
            const d = await meshFetch('/tasks?limit=10')
            return { text: (d.tasks || []).map((t) => `${t.id} [${t.status}] ${t.agent} · ${String(t.message || '').slice(0, 60)}`).join('\n') || '没有任务' }
          }
          if (args.action === 'sessions') {
            if (!args.agent) return { text: 'sessions 需要 agent' }
            let d = null
            let meshError = ''
            const nativeLimit = args.agent === 'dsh' ? 50 : 10
            try { d = await meshFetch('/agents/' + encodeURIComponent(args.agent) + '/sessions?limit=' + nativeLimit) } catch (e) { meshError = String(e?.message || e) }
            if (d && d.supported) {
              const rows = args.agent === 'dsh' ? visibleDshSessions(d.sessions || [], 12) : (d.sessions || [])
              if (args.agent === 'dsh' && rows.length < 12) {
                // 原生最近会话里夹着大量 mnemon 内部会话，可能把较早的真实会话挤出 limit=50；用本地索引补足，原生字段优先。
                const seen = new Set(rows.map((r) => String(r.id)))
                const archivedIds = readDshArchivedIds()
                for (const s of recentAgentSessions(store.loadLedger(), 'dsh', 12, archivedIds)) {
                  if (rows.length >= 12) break
                  if (seen.has(String(s.id))) continue
                  rows.push(s); seen.add(String(s.id))
                }
              }
              const note = args.agent === 'dsh' ? 'agent-mesh 原生列表优先 + 了解你索引补足；已剔除 mnemon 内部运行会话，最多 12 条' : (args.agent === 'workbuddy-desktop' ? '桌面桥真实会话；运行中显示「运行中」，空闲显示「空闲」' : '')
              return { text: `近期 ${args.agent} 会话（agent-mesh 原生列表${note ? `；${note}` : ''}）：\n` + (formatDispatchSessions(rows) || '没有会话') + '\n（带 session=<上面的 id> 才是续接该会话；不带 session 会新建会话。）' }
            }
            // agent-mesh 的 DSH 适配器不支持列会话：用本地「了解你」会话索引兜底，避免大总管找不到原维护会话。
            const archivedIds = args.agent === 'dsh' ? readDshArchivedIds() : []
            const local = recentAgentSessions(store.loadLedger(), args.agent, 12, archivedIds)
            if (local.length) {
              const reason = d && d.note ? d.note : (meshError || '该 agent 不提供远程会话列表')
              return { text: `近期 ${args.agent} 会话（来自了解你索引；mesh：${reason}）：\n` + formatDispatchSessions(local) + '\n（续接必须带 session=<上面的 id>；不带 session 会新建会话；只列最近 12 个，过旧可用更完整索引。）' }
            }
            if (!d) return { text: `无法列出 ${args.agent} 会话（mesh：${meshError}；了解你索引里也没有近期该 agent 会话）` }
            return { text: '该 agent 不支持列出会话，了解你索引里也没有近期记录：' + (d.note || '') }
          }
          if (args.action === 'cancel') {
            let meshTaskId = String(args.taskId || '').trim()
            if (!meshTaskId) return { text: 'cancel 需要 taskId（agent-mesh 派活返回的 taskId；也可传带 meshTaskId 的大总管任务 id）' }
            const beforeTasks = store.loadTasks()
            const byLocalId = beforeTasks.find((t) => t.id === meshTaskId && t.meshTaskId)
            if (byLocalId) meshTaskId = String(byLocalId.meshTaskId)
            try {
              const t = await meshFetch('/tasks/' + encodeURIComponent(meshTaskId) + '/cancel', { method: 'POST', body: {} })
              if (t?.status !== 'cancelled') return { text: `网关未返回 cancelled 状态（taskId=${meshTaskId}，status=${t?.status || '未知'}）；未修改本地任务。` }
              const now = Date.now()
              const tasks = store.loadTasks()
              const updated = []
              let changed = false
              for (const task of tasks) {
                if (!task || task.archived || task.meshTaskId !== meshTaskId) continue
                const patch = taskCancelPatch(task, t, now)
                if (!patch) continue
                Object.assign(task, patch)
                changed = true
                updated.push(task.id)
              }
              if (changed) store.saveTasks(tasks)
              store.appendAudit({ type: 'dispatch_cancelled', meshTaskId, agent: t.agent || '', status: 'cancelled', cancelReason: t.cancelReason || 'user', tasks: updated })
              return { text: `已取消派活任务 ${meshTaskId}（agent=${t.agent || '?'}，status=cancelled，reason=${t.cancelReason || 'user'}）。${updated.length ? `已同步看板任务：${updated.join('、')}（活动卡改为 waiting 并停止跟踪/通知）。` : '未找到对应本地看板任务（仅取消网关任务）。'}` }
            } catch (e) {
              const msg = String(e?.message || e)
              store.appendAudit({ type: 'dispatch_cancel_failed', meshTaskId, error: msg.slice(0, 200) })
              if (e?.status === 409 || e?.status === 404) {
                let mt = null
                try { mt = await meshFetch('/tasks/' + encodeURIComponent(meshTaskId)) } catch { /* not found on old/new gateway */ }
                if (e?.status === 404) {
                  if (mt) return { text: `当前 agent-mesh 网关不支持取消运行中任务（路由不存在，需要 0.3.0+）；任务 ${meshTaskId} 仍存在，status=${mt.status}。本次未取消。` }
                  return { text: `取消失败：任务 ${meshTaskId} 不存在（或当前 agent-mesh 网关版本过旧不支持取消，需要 0.3.0+）。本次未取消。` }
                }
                const st = mt?.status || e?.data?.status || 'unknown'
                if (mt && mt.status === 'running' && mt.cancellable === false) return { text: `任务 ${meshTaskId} 正在运行但不可取消：agent-mesh 0.3.0 只支持取消它自己启动的本地 headless 子进程任务（hermes/codex/antigravity CLI/dsh headless）；DSH 桌面 IPC 注入、opencode HTTP、antigravity-desktop 等任务不可取消。` }
                if (['done', 'error', 'cancelled'].includes(st)) return { text: `任务 ${meshTaskId} 已是 ${st} 状态，无需取消；未修改本地任务。` }
                const detail = mt?.message || (e?.data && typeof e.data === 'object' ? e.data.message : '') || msg
                return { text: `任务 ${meshTaskId} 当前不可取消（status=${st}）：${detail}` }
              }
              return { text: '取消派活失败：' + msg }
            }
          }
          if (args.action === 'status') {
            if (!args.taskId) return { text: 'status 需要 taskId' }
            const t = await meshFetch('/tasks/' + encodeURIComponent(args.taskId))
            const result = t.result ? String(typeof t.result === 'string' ? t.result : JSON.stringify(t.result)).slice(0, 4000) : null
            return { text: JSON.stringify({ id: t.id, agent: t.agent, status: t.status, createdAt: t.createdAt, startedAt: t.startedAt, finishedAt: t.finishedAt, durationMs: t.durationMs, cancellable: t.cancellable, cancelledAt: t.cancelledAt || null, cancelReason: t.cancelReason || null, result, error: t.error || null }, null, 1) }
          }
          if (!args.agent || !args.message) return { text: 'send 需要 agent 和 message' }
          const existingId = String(args.existingTaskId || '').trim()
          let existingTask = null
          if (existingId) {
            existingTask = store.loadTasks().find((t) => t.id === existingId && !t.archived)
            if (!existingTask) return { text: `existingTaskId 找不到未归档任务 ${existingId}；未发出派活。请先 dazongguan_task action=list 核对 id。` }
            if (existingTask.status === 'paused') return { text: `任务 ${existingId} 还是 paused；未发出派活。必须先实测恢复条件，并用 dazongguan_task action=update 写 status=doing + resumeCheckNote 记下结果，再带 existingTaskId 续派。` }
            const archivedKeysForDispatch = await readArchivedSessionKeys().catch(() => new Set())
            const dispatchPrep = prepareDispatchExistingTask(existingTask, archivedKeysForDispatch, Date.now())
            if (dispatchPrep.blocked) return { text: `任务 ${existingId} 已因关联会话归档自动结案；未发出派活。若要继续，请先用 dazongguan_task action=update 显式传 status 为非 done 状态（如 doing 或保持当前非 done 状态）重开，再带 existingTaskId 续派。` }
            if (dispatchPrep.patch) { existingTask.__archiveReopenKeys = dispatchPrep.patch.archivedSessionOverrideKeys }
          }
          const route = planDispatchRoute({ existingTask, agent: args.agent, session: args.session || '', newSession: args.newSession === true, cwd: args.cwd || '' })
          if (!route.ok) return { text: '未发出派活：' + route.error }
          const resolvedSession = route.session || ''
          let dispatchMessage = String(args.message)
          try {
            const conf = store.loadSettings()
            if (conf.experience?.enabled && conf.experience?.read) {
              const block = await engine.experience.injectionForText([args.taskTitle || '', args.taskSummary || '', args.message].join('\n'), { maxCards: conf.experience.maxCards, maxChars: conf.experience.maxInjectionChars, perCardChars: conf.experience.perCardChars })
              if (block) dispatchMessage += '\n\n' + block
            }
          } catch (e) { store.appendAudit({ type: 'experience_inject_error', where: 'dispatch', error: String(e?.message || e).slice(0, 160) }) }
          const body = { agent: args.agent, message: dispatchMessage, from: 'dazongguan', waitTurn: args.wait === true }
          if (resolvedSession) body.session = resolvedSession
          // 自动续接已有原会话时不传 cwd（避免拿新工作目录干扰按会话路由）；显式会话/新会话保留调用方 cwd
          if (args.cwd && !route.autoSession) body.cwd = args.cwd
          const dispatchAt = Date.now()
          const dispatchHash = dispatchMessageHash(dispatchMessage)
          const pendingSessionBind = !resolvedSession && !!route.isNewSession
          const needsArchiveReopen = !!(existingTask && Array.isArray(existingTask.__archiveReopenKeys))
          const dispatchOverrideKeys = needsArchiveReopen ? existingTask.__archiveReopenKeys : null
          if (existingTask) {
            store.patchTask(existingTask.id, { dispatchPendingAt: dispatchAt }, { touch: false })
            existingTask = store.loadTasks().find((t) => t.id === existingTask.id) || { ...existingTask, dispatchPendingAt: dispatchAt }
          }
          let d
          try { d = await meshFetch('/send', { method: 'POST', body }) } catch (e) {
            if (existingTask) {
              const latest = store.loadTasks().find((t) => t.id === existingTask.id)
              if (latest && Number(latest.dispatchPendingAt) === dispatchAt) store.patchTask(existingTask.id, { dispatchPendingAt: undefined }, { touch: false })
              store.appendAudit({ type: 'dispatch_send_failed', existingTaskId: existingTask.id, agent: args.agent, error: String(e?.message || e).slice(0, 160) })
            }
            throw e
          }
          store.appendAudit({ type: 'dispatch', agent: args.agent, taskId: d.taskId, by: 'dazongguan', session: resolvedSession, autoSession: !!route.autoSession, newSession: !!route.isNewSession, existingTaskId: existingTask ? existingTask.id : '' })
          let taskNote = ''
          try {
            const now = Date.now()
            if (existingTask) {
              const link = buildDispatchLink(existingTask, { agent: args.agent, meshTaskId: d.taskId, session: resolvedSession, nextStep: '', now, autoSession: !!route.autoSession, explicitNewSession: !!route.explicitNewSession, cwd: args.cwd || '', messageHash: dispatchHash, startedAt: dispatchAt, pendingSessionBind })
              const merged = { ...existingTask, ...link, dispatchPendingAt: undefined }
              delete merged.__archiveReopenKeys
              if (needsArchiveReopen) {
                merged.archivedSessionManualOverrideAt = now
                merged.archivedSessionOverrideKeys = dispatchOverrideKeys
                merged.archivedSessionPendingConfirm = false
                if (merged.resultSummary === ARCHIVED_CLOSED_SUMMARY || merged.resultSummary === ARCHIVED_CLOSED_PENDING_NOTICE) merged.resultSummary = ''
              }
              store.upsertTask(merged)
              if (needsArchiveReopen) store.appendAudit({ type: 'task_archive_reopened_by_dispatch', taskId: existingTask.id, via: 'dispatch', fromStatus: existingTask.status })
              store.appendAudit({ type: 'dispatch_resumed', taskId: existingTask.id, agent: args.agent, meshTaskId: d.taskId, session: resolvedSession ? 'yes' : 'no', sessionId: resolvedSession, autoSession: !!route.autoSession, newSession: !!route.isNewSession })
              const routeText = resolvedSession
                ? (route.autoSession ? `已自动续接任务记录的原会话 ${resolvedSession}。` : `已续接会话 ${resolvedSession}。`)
                : `⚠ 未指定 session，已在 ${args.agent} 新建会话（不是续接原会话；新会话 id 会自动回写到任务）；若本应回原会话，请用 action=sessions 查找后带 session 重新派发。`
              taskNote = `已关联回原任务 ${existingTask.id}，不另建卡。${routeText}${route.explicitNewSession && route.warning ? ' ' + route.warning : ''}`
            } else {
              const copy = dispatchBoardCopy({ agent: args.agent, message: args.message, taskTitle: args.taskTitle, taskSummary: args.taskSummary })
              store.upsertTask({
                id: 'task-mesh-' + d.taskId,
                title: copy.title,
                status: 'todo',
                nextStep: copy.nextStep,
                agent: args.agent,
                notes: copy.notes,
                source: 'dispatch',
                meshTaskId: d.taskId,
                session: resolvedSession,
                continued: !!resolvedSession,
                meshStatus: 'queued',
                dispatchCwd: String(args.cwd || ''),
                dispatchMessageHash: dispatchHash,
                dispatchStartedAt: dispatchAt,
                pendingSessionBind,
                explicitNewSession: !!route.explicitNewSession,
                previousDispatchSession: '',
                sessionBoundAt: resolvedSession ? dispatchAt : 0,
                createdAt: now,
                updatedAt: now,
              })
              const routeText = resolvedSession
                ? `已续接会话 ${resolvedSession}。`
                : `⚠ 未指定 session，已新建 ${args.agent} 会话（不是续接；新会话 id 会自动回写到任务）。`
              taskNote = `已加入任务看板。${routeText}`
            }
          } catch (e) {
            store.appendAudit({ type: 'dispatch_task_error', error: String(e?.message || e).slice(0, 120) })
            if (existingTask) {
              try {
                const latest = store.loadTasks().find((t) => t.id === existingTask.id)
                if (latest && Number(latest.dispatchPendingAt) === dispatchAt) store.patchTask(existingTask.id, { dispatchPendingAt: undefined }, { touch: false })
              } catch { /* ignore */ }
              taskNote = '已发出，但写回任务关联失败：' + String(e?.message || e).slice(0, 120)
            }
          }
          return { text: `已派给 ${args.agent}，taskId=${d.taskId}（status=${d.status}）。${taskNote}${existingTask ? '' : `用 {action:"status", taskId:"${d.taskId}"} 查结果。`}` }
        } catch (e) { return { text: '派活失败：' + String(e?.message || e) } }
      },
    },
    {
      name: 'dazongguan_watch',
      description: "管理「关注」清单：action=list|add|update|remove|record（record 回写 id、taskId、summary、worthTelling、worthDoing、relatedTaskIds）。add/update 字段：topic(必填)、sources、condition、frequency hourly/daily/weekly、at HH:MM、weekday 1-7、agent(可空)、enabled；老板说帮我盯/别盯/改成每天时用 add/update/remove。topic/sources/condition/summary 会直接显示在老板的关注页和回复里，必须说人话。完整字段/规则见 dazongguan_help topic=watch。",
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'add', 'update', 'remove', 'record'] }, id: { type: 'string' }, topic: { type: 'string', description: '关注什么话题（用老板一眼看懂的大白话写，≤40 字）' }, sources: { type: 'string', description: '去哪里看：网站/站点/搜索词/账号/仓库等' }, condition: { type: 'string', description: '什么情况下值得告诉老板（用大白话写，例如「16GB 内存低于 600 元才说」）' }, frequency: { type: 'string', enum: ['hourly', 'daily', 'weekly'] }, at: { type: 'string', description: 'HH:MM，daily/weekly 用，默认 09:00' }, weekday: { type: 'number', description: 'weekly 用：1=周一 … 7=周日' }, agent: { type: 'string', description: '指定谁去看，留空=大总管自己' }, enabled: { type: 'boolean' }, taskId: { type: 'string', description: 'record 时：查看任务 id' }, summary: { type: 'string', description: 'record 时：用大白话写这次看到了什么、对老板有什么用（一两句）或失败原因' }, worthTelling: { type: 'boolean' }, worthDoing: { type: 'boolean' }, failed: { type: 'boolean', description: 'record 时：查不了/被登录挡住/打不开=true（不要编内容）' }, relatedTaskIds: { type: 'array', items: { type: 'string' } } }, required: ['action'], additionalProperties: false },
      output: textOut, timeoutMs: 8000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        try {
          const p = engine.proactive
          if (args.action === 'list') {
            const st = p.listWatches()
            if (!st.items.length) return { text: '关注清单是空的。（老板可在对话里说关注什么，或在插件「关注」页新增）' }
            let schedNotes = []
            try { schedNotes = engine.watchScheduleNotice ? engine.watchScheduleNotice() : [] } catch { schedNotes = [] }
            return { text: st.items.map((w) => `- ${w.id} [${w.enabled === false ? '暂停' : '启用'}]《${w.topic}》看哪里：${w.sources || '自行搜索'}；什么情况说：${w.condition || '有新变化才说'}；多久：${watchFrequencyLabel(w)}${w.lastResultAt ? `；上次（${new Date(w.lastResultAt).toLocaleString('zh-CN', { hour12: false })}）：${String(w.lastResult || '').slice(0, 160)}` : ''}${w.dshScheduleId ? `；关联 DSH 日程《${w.dshScheduleTitle || w.dshScheduleId}》` : ''}`).join('\n') + (schedNotes.length ? '\n\n' + schedNotes.join('\n') : '') }
          }
          if (args.action === 'add') {
            if (!args.topic || !args.sources) return { text: 'add 需要 topic（关注什么话题）和 sources（去哪里看）' }
            const w = p.saveWatch({ ...args, id: '', origin: 'chat' }) // add 永远新建；不带 id，避免把 id 与已有项冲突或误当更新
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
            if (wd) return { text: '已回写关注项：本次发现可能值得做（已留在关注结果里）。下一次每晚维护的「值得做」评审会考虑；不要当场调研或动手。' }
            return { text: '已回写关注项：本次无值得说/值得做的内容；查看任务已自动归档（不占任务页）。' }
          }
          return { text: '未知 action' }
        } catch (e) { return { text: '关注操作失败：' + String(e?.message || e) } }
      },
    },
    {
      name: 'dazongguan_suggestions',
      description: "管理「值得做」建议：合格候选立即通知、不限每天条数；discovery.mode 决定 ask=先提一嘴（不调研不动手）、research=先只读查清再汇报、do=直接推进但外部副作用先问老板。action=list|respond|resume；respond={id,decision:accept|reject,note?} 仅老板明确表态才调用，不要替他决定；resume 恢复被连续拒绝暂停 7 天的发现；accept 关联原任务或建正式任务。详见 dazongguan_help topic=suggestions。",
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
      description: '读取「了解你」提炼的用户习惯（用户习惯用哪个 agent / 子 agent 做什么类型的工作、身份安排、工作流程等）。大总管给建议或安排工作前先看这个。',
      parameters: { type: 'object', properties: { all: { type: 'boolean', description: '包含已失效的习惯（默认只给有效）' } }, additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => true,
      async execute(args = {}) {
        const h = store.loadHabits()
        const list = (h.habits || []).filter((x) => args.all || x.status !== 'retired')
        if (!list.length) return { text: '还没有用户习惯（了解你还没跑完或没有足够数据）。' }
        return { text: list.map((x) => `- [${x.kind}] ${x.statement}（${x.confidence}${x.evidence ? `；依据：${x.evidence}` : ''}）`).join('\n') }
      },
    },
    {
      name: 'dazongguan_prefs',
      description: "读取/修改大总管设置：LLM 预算、投递会话、分析范围、事件确认级别、「值得做」方式与新任务默认推进策略。老板说以后发现值得做先自己调研/直接做/先问我时用 discoveryMode（ask/research/do）。defaultAdvancePolicy 设置新任务默认推进策略（manual/auto/observe；默认 manual 等用户手动，显式单任务 advancePolicy 优先）。主动建议评审随「每晚维护」运行（设置页可改开关/时间），不再单独配置频率。",
      parameters: { type: 'object', properties: { analysisRange: { type: 'string', enum: ['all', '7d', '14d', '30d'] }, llmBudget: { type: 'number' }, sessionId: { type: 'string' }, levels: { type: 'object' }, enabled: { type: 'boolean' }, discoveryEnabled: { type: 'boolean', description: '是否主动找「值得做」的事（默认开，随每晚维护评审）' }, discoveryMode: { type: 'string', enum: ['ask', 'research', 'do'], description: '发现后怎么做：ask=先提一嘴（默认，不调研不动手）；research=主动调研（只读查清再汇报）；do=主动做（无需先等老板同意，直接调研/推进；外部副作用仍先问）' }, defaultAdvancePolicy: { type: 'string', enum: ['manual', 'auto', 'observe'], description: '新任务默认推进策略（默认 manual=等用户手动；dispatch 任务仍 auto；单任务可用 advancePolicy 覆盖）' } }, additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => false,
      async execute(args = {}) {
        const patch = {}
        for (const k of ['analysisRange', 'enabled']) if (args[k] !== undefined) patch[k] = args[k]
        if (args.llmBudget !== undefined) patch.llm = { ...(patch.llm || {}), dailyBudget: Number(args.llmBudget) || 0 }
        if (args.sessionId !== undefined) patch.channels = { ...(patch.channels || {}), sessionId: args.sessionId }
        if (args.levels !== undefined) patch.levels = args.levels
        if (args.discoveryEnabled !== undefined || args.discoveryHours !== undefined || args.discoveryMode !== undefined) patch.discovery = { ...(patch.discovery || {}), ...(args.discoveryEnabled !== undefined ? { enabled: !!args.discoveryEnabled } : {}), ...(args.discoveryHours !== undefined ? { hours: Number(args.discoveryHours) || 24 } : {}), ...(args.discoveryMode !== undefined ? { mode: ['ask', 'research', 'do'].includes(args.discoveryMode) ? args.discoveryMode : 'ask' } : {}) }
        if (args.defaultAdvancePolicy !== undefined) { if (!['manual', 'auto', 'observe'].includes(String(args.defaultAdvancePolicy))) return { text: 'defaultAdvancePolicy 只能是 manual / auto / observe' }; patch.tasks = { ...(patch.tasks || {}), defaultAdvancePolicy: String(args.defaultAdvancePolicy) } }
        const s = Object.keys(patch).length ? store.saveSettings(patch) : store.loadSettings()
        return { text: `当前设置：开启=${s.enabled}；分析范围 ${s.analysisRange}；LLM 预算 ${s.llm.dailyBudget || '无限'}；事件确认级别 ${JSON.stringify(s.levels)}；投递会话 ${s.channels.sessionId || '未设置'}；找「值得做」：${s.discovery.enabled ? '随每晚维护评审' : '关闭'}，方式：${s.discovery.mode === 'research' ? '主动调研（先只读查清再汇报）' : s.discovery.mode === 'do' ? '主动做（直接推进；外部副作用仍先问）' : '先提一嘴（默认，不调研不动手）'}；新任务默认推进策略：${s.tasks?.defaultAdvancePolicy || 'manual'}（单任务 advancePolicy 可覆盖；dispatch 任务默认 auto）。` }
      },
    },
    {
      name: 'dazongguan_help',
      description: '按需查看大总管各工具的完整用法原文（长说明已移出每轮 schema）。topic 填工具简称，如 dispatch/task/watch/dossier/reconcile/suggestions/session/backup；不传则列出可用主题。',
      parameters: { type: 'object', properties: { topic: { type: 'string', description: '工具简称或全名；留空列出主题' } }, additionalProperties: false },
      output: textOut, timeoutMs: 5000, isConcurrencySafe: () => true,
      async execute(args = {}) {
        const text = resolveToolHelpTopic(args.topic)
        if (text) return { text }
        if (!String(args.topic || '').trim()) return { text: '可查看的完整用法主题：' + toolHelpTopicNames() + '。调用 dazongguan_help topic=<工具简称> 查看。' }
        return { text: '没有这个帮助主题：' + String(args.topic).slice(0, 60) + '。可选：' + toolHelpTopicNames() }
      },
    },
  ]
  try {
    const modelTools = compactToolSchemas(tools)
    const dispatchTool = modelTools.find((def) => def.name === 'dazongguan_dispatch')
    ctx.inject(['tools'], (scoped) => {
      for (const def of modelTools) {
        if (def === dispatchTool) continue // 派活依赖工具可用性确认后再注册（缺失时不出现在模型工具列表里）
        try { scoped.effect(() => scoped.tools.register(def)) } catch (e) { log('tool register failed: ' + String(e?.message || e)) }
      }
    })
    if (dispatchTool) {
      void Promise.resolve(toolDeps.start()).then(() => {
        if (toolDeps.isDisposed() || !toolDeps.isAvailable('mesh')) return
        try {
          ctx.inject(['tools'], (scoped) => {
            try { scoped.effect(() => scoped.tools.register(dispatchTool)) } catch (e) { log('dispatch tool register failed: ' + String(e?.message || e)) }
          })
        } catch (e) { log('dispatch tool context unavailable: ' + String(e?.message || e)) }
      }).catch((e) => log('dispatch tool readiness error: ' + String(e?.message || e)))
    }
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
