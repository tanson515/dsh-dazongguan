// 大总管 event engine: scheduler → sources → gate → decision → action → audit.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hashId, scanSchedules, scanOpencodeSessions, scanDshFailedSessions, scanHermesFailedSessions } from './sources.js'
import { localDateString, onboardingStageOf } from './store.js'
import { createLlm } from './llm.js'
import { createSync } from './sync.js'
import { notifyWindows } from './notify.js'
import { prepareInsight, summarizeSessions, finalizeInsight, AGENT_LABEL, STATUS_LABEL, habitsBrief, syncTasksFromLedger, buildHabitsInjection, rangeDays, collectInsightSessions, parseJsonObjects, insightJobRestartNeeded, freshInsightJobFor, insightSummaryLists, latestItemActivity, latestTaskActivity, filterStaleNewResults, readArchivedSessionKeys } from './insight.js'
import { runProgressSync, runLiveEvidenceSync, LIVE_EVIDENCE_INTERVAL_MS } from './progress.js'
import { isTaskClosedByArchivedSession, reconcileArchivedSessionTasks } from './archived-sessions.js'
import { buildAgentFailureAlerts, pruneDeliveredEvents, buildWatchTimeoutAlerts } from './alerts.js'
import { workspacePathOf, resolveWorkspaceByPath, isWorkspaceSessionOwnedError } from './workspace-compat.js'
import { discoverSessionChanges, buildSessionDiscoveryBlock, discoverySummaryText, markDiscoveryNotified, SESSION_DISCOVERY_NOTIFY_PREFIX } from './session-discovery.js'
import { reconcileWatchSchedules, buildWatchScheduleBlock, watchScheduleShortNotice } from './watch-schedule.js'
import { computeExecHealth, buildExecHealthBlock } from './exec-health.js'
import { sanitizeWatch, isWatchDue, watchFrequencyLabel, proposalSim } from './watch.js'
import { meshFetch, meshStatusToTaskStatus, meshResultText } from './mesh.js'
import { findNewDshSession } from './dispatch-session-bind.js'
import { opencodeLastReplyText } from './insight.js'
import { readMeshReminders, formatMeshReminderSummary } from './mesh-observe.js'
import { createProactive } from './proactive.js'
import { PLAIN_GUIDE, PLAIN_ALL_GUIDE, LEARNING_INTRO_TEXT, learningWaitReply, buildLearningReport } from './plain.js'
import { buildResumeReviewBlock } from './resume.js'
import { sweepTaskRuntime, workItemsDue, buildRuntimeWorkBlock, markWorkDispatched } from './task-runtime.js'
import { inspectNightlyReconcile, beginNightlyReconcile, failNightlyReconcile, timeoutNightlyReconcile, buildNightlyReconcilePrompt, requestNightlyReconcile, peekRestoreReconcileMarker, markRestoreReconcileMarkerConsumed, collectMissingTaskCandidates, pendingMissingReviews } from './nightly-reconcile.js'
import { shouldAutoRequestOwnerRollover, requestOwnerSessionRollover, ownerPressureRatio, OWNER_ACTIVATION_PHASE, OWNER_RETRY_KIND, getOwnerActivation, getOwnerRotation, getOwnerRetryAt, getOwnerRolloverPatrol, clearOwnerRolloverPatrol, noteOwnerBacklogFailure, clearOwnerBacklogFailure } from './owner-lifecycle-state.js'
import { createOwnerLifecycleRuntime } from './owner-lifecycle-runtime.js'
import { createExperienceService } from './experience.js'
import { buildPatrolBrief, buildPatrolWorkerPrompt, parsePatrolDecision, heartbeatBriefHash, heartbeatNoticeHash, heartbeatReasonCooldownMs, taskRealLastActivity, taskAdvancePolicy, isWaitingDigestWindow, HEARTBEAT_NOTIFY_COOLDOWN_MS, HEARTBEAT_WORKER_MAX_TOKENS, HEARTBEAT_WORKER_RETRY_MAX_TOKENS, HEARTBEAT_WORKER_TIMEOUT_MS, PAUSED_RECHECK_MS, isUserGatedPause } from './heartbeat.js'

// 新结果每轮最多发 max 条，溢出留在 pendingResults 下一轮（纯函数便于回归测试）
export const SHARED_MEMORY_WRITE_BOUNDARY = '【shared-memory 写入边界】共享经验库只写可复用的工作法、踩坑、命令或决策等非私密经验；绝不把用户习惯/个人画像、任务看板/档案/配置状态、凭据、原始聊天或私人数据写入 shared-memory。用户习惯只留在大总管内部 habits.json；需要写共享库时先抽象成不含个人信息的工作方法。'
export function batchNewResults(results, max = 5) {
  const arr = Array.isArray(results) ? results : []
  const cap = Math.max(1, Math.min(20, Number(max) || 5))
  return { batch: arr.slice(0, cap), remaining: Math.max(0, arr.length - cap) }
}

// “只观察”任务的结果不进全局 [新结果] 投递，避免用户已设为安静的任务仍被系统级通知打扰。
export function filterObservedNewResults(tasks, items, results, settings = null) {
  const allTasks = Array.isArray(tasks) ? tasks : []
  const openTasks = allTasks.filter((t) => t && !t.archived && !isTaskClosedByArchivedSession(t))
  const isObs = (t) => taskAdvancePolicy(t, settings) === 'observe'
  const observeTasks = openTasks.filter(isObs)
  if (!observeTasks.length) return { visible: Array.isArray(results) ? results.filter(Boolean) : [], observed: [] }
  const otherTasks = openTasks.filter((t) => !isObs(t))
  const itemMap = new Map((Array.isArray(items) ? items : []).map((it) => [it.id, it]))
  // 收集任务及其对应工作项的可识别信息：observe 与非 observe 分开，名称/会话共享时非 observe 优先（结果仍可见）。
  const collect = (list) => {
    const keys = new Set(); const ids = new Set(); const titles = new Set()
    for (const t of list) {
      if (t.title) titles.add(String(t.title))
      if (t.insightTitle) titles.add(String(t.insightTitle))
      if (t.sessionId) ids.add(String(t.sessionId))
      for (const id of (Array.isArray(t.sessionIds) ? t.sessionIds : [])) ids.add(String(id))
      for (const k of (Array.isArray(t.sessionKeys) ? t.sessionKeys : [])) keys.add(String(k))
      const it = t.insightId ? itemMap.get(t.insightId) : null
      if (it) {
        if (it.title) titles.add(String(it.title))
        for (const k of (Array.isArray(it.sessionKeys) ? it.sessionKeys : [])) keys.add(String(k))
        for (const id of (Array.isArray(it.sessionIds) ? it.sessionIds : [])) ids.add(String(id))
      }
    }
    return { keys, ids, titles }
  }
  const obs = collect(observeTasks)
  const other = collect(otherTasks)
  const visible = []; const observed = []
  for (const r of (Array.isArray(results) ? results : [])) {
    if (!r) continue
    const key = String(r.key || ''); const keyId = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key
    const hitOtherKey = (key && other.keys.has(key)) || (keyId && other.ids.has(keyId))
    const hitObsKey = (key && obs.keys.has(key)) || (keyId && obs.ids.has(keyId))
    if (hitOtherKey) { visible.push(r); continue } // 共享会话/键：只要命中任何非 observe 任务就照常可见
    if (hitObsKey) { observed.push(r); continue }
    // 标题仅兜底：同名时非 observe 优先可见，只有纯 observe 同名才隐藏。
    const title = String(r.task || '')
    const hitOtherTitle = title && other.titles.has(title)
    const hitObsTitle = title && obs.titles.has(title)
    if (hitOtherTitle) visible.push(r)
    else if (hitObsTitle) observed.push(r)
    else visible.push(r)
  }
  return { visible, observed }
}

// 合并/清理任务 syncConflict 的字段，不覆盖歧义标记或无关冲突字段；语义未变时不改对象（避免 churn）。
function updateTaskConflict(task, { addFields = [], clearFields = [], observedNextStep = '', now = Date.now() } = {}) {
  const prev = task.syncConflict && typeof task.syncConflict === 'object' ? task.syncConflict : null
  const fields = new Set(Array.isArray(prev?.fields) ? prev.fields : [])
  for (const f of clearFields) fields.delete(f)
  for (const f of addFields) fields.add(f)
  let next
  if (prev?.ambiguous) next = { ...prev, fields: [...fields], observedNextStep: observedNextStep || prev.observedNextStep || '', at: now }
  else if (fields.size) next = { fields: [...fields], observedNextStep: observedNextStep || prev?.observedNextStep || '', at: now }
  else next = ''
  const core = (v) => v && typeof v === 'object' ? JSON.stringify({ fields: v.fields || [], ambiguous: !!v.ambiguous, sessionKey: v.sessionKey || '', observedNextStep: v.observedNextStep || '' }) : JSON.stringify(v || '')
  if (core(prev) === core(next)) return false
  task.syncConflict = next
  return true
}

export function createEngine({ ctx, store, log = () => {}, backup = null, toolDeps = null }) {
  const llm = createLlm(ctx, store)
  const experience = createExperienceService({
    store,
    llm,
    dataDir: store.dataDir || '',
    log,
    availability: toolDeps ? () => toolDeps.status().sharedMemory : null,
  })
  const sync = createSync({ store })
  const proactive = createProactive({ store, llm })
  const get = (name) => { try { return ctx.get(name) } catch { return undefined } }
  const ownerLifecycle = createOwnerLifecycleRuntime({ store, get, backup, llm, deliverToSession, deliverOwnerBacklog, resolveOwnerWorkspace })
  let running = false
  let tickTimer = null
  let bootTimer = null
  let lastTickAt = 0
  let stopped = false
  try {
    const mst = store.loadMaintenance()
    if (mst.status === 'running') store.saveMaintenance({ ...mst, status: 'partial', finishedAt: Date.now(), error: '上次维护被中断' })
  } catch { /* ignore */ }

  // ── actions ──────────────────────────────────────────────────────────────
  function eventText(ev) {
    return `${ev.title}${ev.summary ? `\n${ev.summary}` : ''}${ev.url ? `\n${ev.url}` : ''}\n（来自大总管 · ${ev.source || ''}）`
  }

  // 只等「消息被会话收下（入队）」这一步，不等大总管把活干完；默认给 60s 留足冷会话恢复时间
  function deliverTimeoutMs() {
    const n = Number(process.env.DAZONGGUAN_DELIVER_TIMEOUT_MS)
    return Number.isFinite(n) && n > 0 ? n : 60000
  }

  async function deliverToSession(sessionId, text, opts = {}) {
    const sc = get('sessionController')
    if (!sessionId) throw new Error('未配置投递会话 sessionId')
    let outText = String(text ?? '')
    // 经验学习：只给 owner 会话、且只在正式任务消息上按需注入少量相关经验；欢迎/学习/关闭时跳过。
    try {
      const conf = store.loadSettings()
      if (opts.experience !== false && conf.experience?.enabled && conf.experience?.read && sessionId === conf.channels?.sessionId && onboardingStageOf(conf) === 'ready') {
        const block = await experience.injectionForText(outText, { maxCards: conf.experience.maxCards, maxChars: conf.experience.maxInjectionChars, perCardChars: conf.experience.perCardChars })
        if (block) outText = outText + '\n\n' + block
      }
    } catch (e) {
      try { store.appendAudit({ type: 'experience_inject_error', error: String(e?.message || e).slice(0, 160) }) } catch { /* ignore */ }
    }
    const content = [{ type: 'text', text: outText }]
    const request = { requestId: crypto.randomUUID(), sessionId, mode: 'queue', content }
    // Deliver as a scheduler-style context message (source.kind = schedule), NOT as
    // the user's own words: the session agent then answers the boss in its reply.
    if (sc?.commands?.prompt) {
      // 入队命令正常立刻返回；万一卡住，超时放弃等待（原实现无超时，会让整个巡检锁死在 running=true）
      const ms = deliverTimeoutMs()
      let timer = null
      try {
        await Promise.race([
          Promise.resolve(sc.commands.prompt(request, { kind: 'schedule' })),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`投递到大总管会话超时（${ms}ms）`)), ms); if (timer.unref) timer.unref() }),
        ])
      } finally { if (timer) clearTimeout(timer) }
      return true
    }
    let diag = { hasCommands: !!sc?.commands?.prompt }
    try {
      const agents = get('agents')
      diag.hasAgentsSvc = !!agents?.get
      let agent = agents?.get?.(sessionId)
      diag.found = !!agent
      if (!agent && sc?.resolveAgent) { diag.hasResolve = true; agent = await sc.resolveAgent(sessionId); diag.resolved = !!agent }
      diag.hasFollowup = !!agent?.followup
      if (agent?.followup) {
        agent.followup({ id: crypto.randomUUID(), role: 'user', content, source: { kind: 'schedule' } })
        try { const sessions = get('sessions'); diag.hasSessions = !!sessions?.flush; if (sessions?.flush && agent.session) await sessions.flush(agent.session); diag.flushed = true } catch (e) { diag.flushErr = String(e?.message || e).slice(0, 80) }
        diag.ok = true
        store.appendAudit({ type: 'deliver_path', ...diag })
        return true
      }
    } catch (e) { diag.err = String(e?.message || e).slice(0, 120) }
    store.appendAudit({ type: 'deliver_path', fallbackPrompt: true, ...diag })
    if (!sc?.prompt) throw new Error('sessionController 不可用')
    await sc.prompt(request, AbortSignal.timeout(deliverTimeoutMs()))
    return true
  }

  // 大总管会话不要落在「未分组」：默认/最常用工作区；newSessionCwd 若指向未注册但存在的目录，会先注册/复用一个工作区并优先用它
  async function resolveOwnerWorkspace(settings) {
    const wr = get('workspaceRegistry')
    let list = []
    try { list = wr?.list?.() || [] } catch { list = [] }
    if (!list.length) return null
    const want = String(settings?.channels?.newSessionCwd || '').trim()
    if (want) {
      // 0.4 先按目录解析（resolveByPath，realpath 规范化）；0.3/未命中回退 list + 路径比较。
      const hit = await resolveWorkspaceByPath(wr, want)
      if (hit) return hit
      try {
        if (wr?.create && fs.existsSync(want) && fs.statSync(want).isDirectory()) {
          const created = await wr.create(want, path.basename(String(want).replace(/[\\/]+$/, '')) || '工作区')
          if (created?.id) { store.appendAudit({ type: 'owner_workspace_created', workspaceId: created.id, path: workspacePathOf(wr, created) || want, title: created.title || '' }); return created }
        } else store.appendAudit({ type: 'owner_new_cwd_ignored', path: want, reason: '目录不存在或未注册' })
      } catch (e) { store.appendAudit({ type: 'owner_workspace_create_error', path: want, error: String(e?.message || e).slice(0, 160) }) }
    }
    return pickOwnerWorkspace(settings, wr)
  }
  function pickOwnerWorkspace(settings, wr) {
    let list = []
    try { list = wr?.list?.() || [] } catch { list = [] }
    if (!list.length) return null
    const norm = (x) => String(x || '').replace(/[\\/]+$/, '').toLowerCase()
    const want = String(settings?.channels?.newSessionCwd || '').trim()
    if (want) { const hit = list.find((w) => norm(workspacePathOf(wr, w)) === norm(want)); if (hit) return hit }
    let best = list[0]
    for (const w of list) { if ((w.sessionIds?.length || 0) > (best.sessionIds?.length || 0)) best = w }
    return best
  }

  async function attachOwnerSessionToWorkspace(sid, settings) {
    if (!sid) return null
    const wr = get('workspaceRegistry'); if (!wr?.list) return null
    try {
      const list = wr.list()
      const hit = list.find((w) => (w.sessionIds || []).includes(sid))
      if (hit) return hit
      const ws = await resolveOwnerWorkspace(settings)
      if (!ws || !ws.attachSession) return null
      await ws.attachSession(sid) // 0.3 要求会话 cwd 与工作区目录一致；0.4 不再比对目录，但已被其它工作区记账会抛 WORKSPACE_SESSION_OWNED
      store.appendAudit({ type: 'owner_session_workspace', sessionId: sid, workspaceId: ws.id, workspace: ws.title || '', path: workspacePathOf(wr, ws) })
      return ws
    } catch (e) {
      // 0.4：会话已经归属另一个工作区时 attachSession 抛 WorkspaceSessionOwnedError；直接返回归属工作区，不误触发换大总管会话。
      if (isWorkspaceSessionOwnedError(e)) {
        try {
          const owner = (wr.list?.() || []).find((w) => (w.sessionIds || []).includes(sid))
          if (owner) {
            store.appendAudit({ type: 'owner_session_attach_owned', sessionId: sid, workspaceId: owner.id, workspace: owner.title || '', path: workspacePathOf(wr, owner) })
            return owner
          }
        } catch { /* fall through to generic attach error */ }
      }
      store.appendAudit({ type: 'owner_session_attach_error', sessionId: sid, error: String(e?.message || e).slice(0, 220) }); return null
    }
  }

  // 把收件箱/待确认的积压事件投给（新建/轮换后的）大总管会话（best-effort；已投过的不重复）
  // 每批最多 30 条、最多 5 批（150 条）；原来只投最旧 30 条，超出部分永远没人管
  async function deliverOwnerBacklog(sid, now = Date.now()) {
    let total = 0
    let failed = false
    for (let round = 0; round < 5; round++) {
      const backlog = store.loadEvents().filter((e) => (e.status === 'new' || e.status === 'awaiting_confirm') && e.delivered !== true)
      if (!backlog.length) break
      const recent = backlog.slice(-30) // events 最新在前 → 末尾是最早的未投事件，先投旧货
      try {
        const snap = {}
        await deliverToSession(sid, buildSessionMessage(recent, now, snap, isGuidanceTarget(sid)))
        commitTaskBoardReport(snap)
        for (const ev of recent) store.updateEvent(ev.id, { delivered: true, delivery: 'session' })
        total += recent.length
      } catch (e) {
        failed = true
        try { noteOwnerBacklogFailure(store, { sessionId: sid, error: e, now }) } catch { /* observability must not break delivery */ }
        break // 投递失败不标记，下次轮换/首次建会话时重试
      }
      if (recent.length < 30) break
    }
    if (!failed) {
      try { clearOwnerBacklogFailure(store) } catch { /* best effort */ }
    }
    if (total) store.appendAudit({ type: 'owner_backlog_delivered', sessionId: sid, count: total })
    return total
  }

  async function createSessionAndPrompt(text, title) {
    const sc = get('sessionController')
    if (!sc?.create || !sc?.prompt) throw new Error('sessionController 不可用')
    const settings = store.loadSettings()
    const ws = await resolveOwnerWorkspace(settings)
    const cwd = workspacePathOf(get('workspaceRegistry'), ws) || settings.channels.newSessionCwd || os.homedir()
    // session.create 只接受 workspaceId 或 cwd 二选一（不能同时传）：有工作区时用 workspaceId（0.3/0.4 会话起始目录由工作区环境决定）
    const created = await sc.create(ws ? { workspaceId: ws.id } : { cwd })
    const sid = created?.sessionId
    if (!sid) throw new Error('创建会话失败')
    if (ws) await attachOwnerSessionToWorkspace(sid, settings)
    await sc.prompt({ requestId: crypto.randomUUID(), sessionId: sid, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(deliverTimeoutMs()))
    const st = store.loadState()
    st.trackedSessions = { ...(st.trackedSessions || {}), [sid]: { sessionId: sid, title: title || '任务会话', startedAt: Date.now(), status: 'running' } }
    store.saveState(st)
    return sid
  }

  async function executeAction(ev, trigger, settings) {
    const action = ev.action || trigger?.action || 'A0'
    if (action === 'A0') return { ok: true, detail: 'inbox' }
    const text = eventText(ev)
    try {
      if (action === 'A1') {
        const sid = trigger?.params?.sessionId || settings.channels.sessionId
        if (!sid) return { ok: false, error: '未配置投递会话 sessionId' }
        await deliverToSession(sid, text)
        return { ok: true, detail: 'session:' + sid }
      }
      if (action === 'A2') {
        const sid = await createSessionAndPrompt(trigger?.params?.promptTemplate ? String(trigger.params.promptTemplate).replace('{event}', text) : text, ev.title)
        return { ok: true, detail: 'newsession:' + sid }
      }
      if (action === 'A3') {
        const urls = [settings.channels.notifyWebhook, settings.channels.imWebhook].filter(Boolean)
        const parts = []
        const errs = []
        for (const u of urls) {
          try {
            const res = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: 'dazongguan', title: ev.title, text, url: ev.url }), signal: AbortSignal.timeout(10000) })
            if (!res.ok) throw new Error(`webhook HTTP ${res.status}`)
            parts.push('webhook')
          } catch (e) { errs.push(String(e?.message || e)) }
        }
        if (settings.channels.windowsToast !== false) {
          const t = await notifyWindows(ev.title, (ev.summary || '').slice(0, 120))
          if (t.ok) parts.push('windows-toast'); else errs.push(t.error || 'toast failed')
        }
        if (!parts.length) return { ok: false, error: errs.join('; ') || '未配置通知通道（Webhook / Windows 通知）' }
        return { ok: true, detail: parts.join('+') }
      }
      return { ok: false, error: 'unknown action ' + action }
    } catch (e) {
      return { ok: false, error: String(e?.message || e) }
    }
  }

  // ── digest ───────────────────────────────────────────────────────────────
  function buildDigestText(events, now = Date.now()) {
    const d = new Date(now)
    const p = (n) => String(n).padStart(2, '0')
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    const groups = { mail: [], read: [], social: [], insight: [], task: [], other: [] }
    for (const e of events) {
      if (e.kind === 'mail') groups.mail.push(e)
      else if (e.kind === 'feed' || e.kind === 'hn') groups.read.push(e)
      else if (e.kind === 'social') groups.social.push(e)
      else if (e.kind === 'insight') groups.insight.push(e)
      else if (e.kind === 'task') groups.task.push(e)
      else groups.other.push(e)
    }
    const lines = [`📡 大总管 · ${stamp}`, '', `这次扫到 ${events.length} 条值得说的：`, '']
    const section = (title, arr) => { if (!arr.length) return; lines.push(`${title}（${arr.length}）`); for (const x of arr.slice(0, 6)) lines.push(`• ${x.title}${x.summary ? `\n  ${x.summary.slice(0, 120)}` : ''}${x.url ? `\n  ${x.url}` : ''}`); lines.push('') }
    section('📬 邮件', groups.mail)
    section('👀 值得一看', groups.read)
    section('🔥 热搜 / 帖子', groups.social)
    section('🪞 关于你', groups.insight)
    section('🗂 任务', groups.task)
    section('📌 其他', groups.other)
    lines.push('（来自大总管；打开 插件 → 大总管 可查看详情或忽略）')
    return lines.join('\n')
  }

  // Session prompt: a scheduler-style instruction to the 大总管 session agent —
  // the agent's reply is what the boss reads; we never speak as the boss.
  // ── 统一汇报格式（N10）：汇报时间 + 任务状态分桶 + 其他要关注 ─────────────
  function taskBoardBuckets(tasks) {
    const b = { wait: [], doing: [], paused: [], problem: [], done: [], todo: [] }
    for (const tk of tasks || []) {
      if (tk.error) b.problem.push(tk)
      else if (tk.status === 'paused') b.paused.push(tk)
      else if (tk.status === 'waiting' || tk.status === 'review') b.wait.push(tk)
      else if (tk.status === 'doing') b.doing.push(tk)
      else if (tk.status === 'done') b.done.push(tk)
      else b.todo.push(tk)
    }
    return b
  }
  // ── 任务档案（v4）：洞察发现 → 大总管深读 → 初衷/需求/设计/变动 + 完成标准 + 出处 ──
  function normTaskTitle(s) { let x = String(s || '').trim(); while (x.length > 2 && x.startsWith('《') && x.endsWith('》')) x = x.slice(1, -1).trim(); return x }
// 档案刷新依据：只跟「规范标题 + 状态」走（不含摘要文案——LLM 每次重写摘要措辞都会变，会导致每轮洞察都催大总管重写全部档案，白烧 token）
function dossierStemOfItem(it) { return hashId('ds', normTaskTitle(it.title)) }
  function dossierReady(d) { return !!(d && d.origin && d.requirements && d.design && d.changes) }
  function dossierPending(ledger, settings = null) {
    const tasks = store.loadTasks().filter((x) => !x.archived && !isTaskClosedByArchivedSession(x))
    const doss = store.loadDossiers()
    const out = []
    const seen = new Set()
    for (const it of ledger.items || []) {
      const t = tasks.find((x) => x.insightId === it.id)
      if (!t || seen.has(t.id) || t.status === 'paused' || t.status === 'done') continue // 暂停/已完成不催调研、不催补节点
      if (taskAdvancePolicy(t, settings) === 'observe') continue // 只观察任务不触发档案调研/系统消息
      seen.add(t.id)
      const d = doss[t.id]
      if (!dossierReady(d)) out.push({ task: t, item: it, kind: 'new' })
      else if (d.stem && d.stem !== dossierStemOfItem(it)) out.push({ task: t, item: it, kind: 'update' })
      else if (!t.startedAt || !t.nextAt || !t.nextNode) out.push({ task: t, item: it, kind: 'time' })
    }
    const seenTask = new Set(out.map((x) => x.task.id))
    for (const tk of tasks) {
      if (tk.source === 'watch-check' || seenTask.has(tk.id) || tk.status === 'paused' || tk.status === 'done') continue // 关注查看是轻量任务：不建/不催档案，也不进台账
      if (taskAdvancePolicy(tk, settings) === 'observe') continue
      const dd = doss[tk.id]
      if (!tk.startedAt || !tk.nextAt || !tk.nextNode) out.push({ task: tk, item: null, kind: 'time' })
    }
    return out
  }
  function dossierStemOfTask(taskId) {
    const t = store.loadTasks().find((x) => x.id === taskId)
    if (!t) return ''
    const it = (store.loadLedger().items || []).find((x) => x.id === t.insightId)
    return it ? dossierStemOfItem(it) : ''
  }

  function taskReportStamp(t) {
    return `${t.status}|${t.updatedAt || 0}|${t.nextStep || ''}|${t.resultSummary || ''}|${t.error || ''}|${t.title || ''}`
  }
  function taskBoardSnapshot(now = Date.now(), out = null, { compact = false } = {}) {
    const tasks = store.loadTasks().filter((x) => !x.archived && !isTaskClosedByArchivedSession(x))
    const b = taskBoardBuckets(tasks)
    const st = store.loadState()
    const prev = st.lastTaskReport || {}
    const markOf = (x) => { const pr = prev[x.id]; if (pr === undefined) return '🆕'; return pr === taskReportStamp(x) ? '⏸' : '🔄' }
    const recentDone = b.done.filter((x) => !x.updatedAt || now - Number(x.updatedAt) < 7 * 86400000).sort((x, y) => (Number(y.updatedAt) || 0) - (Number(x.updatedAt) || 0))
    // 报表只写新完成/有变化的完成项；未变化旧完成仍参与下方 next stamps 的计算（变化检测不丢）。
    const recentDoneVisible = recentDone.filter((x) => markOf(x) !== '⏸')
    const agOf = (x) => { const a = String(x.agent || '').trim(); return a ? ` [${a}]` : ' [未标注]' }
    const doss = store.loadDossiers()
    const dsOf = (x) => (dossierReady(doss[x.id]) ? ' [有档案]' : ' [未建档]')
    const when = (ms) => (ms ? new Date(Number(ms)).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '-')
    const parseStartMs = (s) => { const m = String(s || '').match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/); if (!m) return 0; return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0)).getTime() }
    const durText = (ms) => { const mins = Math.floor(Math.max(0, ms) / 60000); if (mins < 1) return '不到 1 分钟'; const h = Math.floor(mins / 60), m = mins % 60; const d = Math.floor(h / 24), hh = h % 24; if (d >= 1) return `${d} 天${hh ? ' ' + hh + ' 小时' : ''}`; if (h >= 1) return `${h} 小时${m ? ' ' + m + ' 分' : ''}`; return `${m} 分钟` }
    const elapsedOf = (x) => { const st = parseStartMs(x.startedAt); if (!st) return ''; const end = x.status === 'done' ? Math.max(Number(x.updatedAt) || 0, st) : now; return durText(end - st) }
    const tmOf = (x) => { const el = elapsedOf(x); const parts = []; if (el) parts.push(x.status === 'done' ? '耗时共 ' + el : '耗时已 ' + el); parts.push('起 ' + (x.startedAt || '-')); if (x.nextAt || x.nextNode) parts.push('节点 ' + ((x.nextAt || '') + (x.nextNode ? ' ' + String(x.nextNode).slice(0, 30) : '')).trim()); if (x.due) parts.push('截止 ' + String(x.due).slice(0, 20)); return '〔' + parts.join(' · ') + '〕' }
    const lgNow = store.loadLedger()
    const policySettings = store.loadSettings()
    const itemByInsight = new Map((lgNow.items || []).map((i) => [i.id, i]))
    const stallHoursOf = (x) => { if (x.status !== 'doing' || x.source === 'watch-check' || taskAdvancePolicy(x, policySettings) !== 'auto' || x.syncConflict?.ambiguous) return 0; const it = x.insightId ? itemByInsight.get(x.insightId) : null; const last = Math.max(latestTaskActivity(x, it, lgNow, x.updatedAt || x.createdAt || 0), Number(x.liveAt) || 0); const h = (now - last) / 3600000; return last && h >= 6 ? Math.floor(h) : 0 }
    const titles = (arr) => arr.map((x) => `${x.id}｜${String(x.title || '').slice(0, 60)}${agOf(x)}${dsOf(x)} ${markOf(x)}${x.nextStep ? '｜' + String(x.nextStep).slice(0, 60) : ''}${stallHoursOf(x) ? '｜⏳ 可能停滞 ' + stallHoursOf(x) + ' 小时（无新会话）' : ''}｜${tmOf(x)}`).join('；') || '无'
    const pausedTitles = (arr) => arr.map((x) => `${x.id}｜${String(x.title || '').slice(0, 60)}${agOf(x)}${dsOf(x)} ${markOf(x)}｜${x.resumeWhen ? '恢复：' + String(x.resumeWhen).slice(0, 50) : '暂停'}${x.nextStep ? '｜' + String(x.nextStep).slice(0, 40) : ''}｜${tmOf(x)}`).join('；') || '无'
    const problems = b.problem.map((x) => `${x.id}｜${String(x.title || '').slice(0, 60)}${agOf(x)}${dsOf(x)} ${markOf(x)}${x.error ? ' — ' + String(x.error).slice(0, 60) : ''}｜${tmOf(x)}`).join('；') || '无'
    // 记下这次汇报时的任务态，供下次比较；消息带 out 时由调用方确认送达后再提交（失败不消费变化标记）
    const next = {}
    for (const tk of tasks) next[tk.id] = taskReportStamp(tk)
    if (out) { out.stamps = next; out.at = now }
    else {
      const st2 = store.loadState()
      st2.lastTaskReport = next
      st2.lastTaskReportAt = now
      store.saveState(st2)
    }
    const since = st.lastTaskReportAt ? new Date(st.lastTaskReportAt).toLocaleString('zh-CN') : '首次汇报'
    if (compact) {
      // 省 token 快照：等待/拍板项全部保留；其余桶只列本轮有变化（markOf !== '⏸'）的行，未变化只给计数，数据仍在任务页可查。
      const row = (x) => `${x.id}｜${String(x.title || '').slice(0, 45)}${agOf(x)}${markOf(x)}${x.nextStep ? '｜' + String(x.nextStep).slice(0, 45) : ''}｜${tmOf(x)}`
      const changed = (arr) => arr.filter((x) => markOf(x) !== '⏸')
      const waitRows = b.wait.slice(0, 12).map(row)
      const recentDoneChanged = changed(recentDone)
      const lines = [
        `（对比上次汇报：${since}）`,
        `⏳ 等待你决定（${b.wait.length}）：${waitRows.join('；') || '无'}${b.wait.length > 12 ? `；另 ${b.wait.length - 12} 项见任务页` : ''}`,
      ]
      const add = (label, arr, max = 6) => { if (!arr.length) return; lines.push(`${label}（${arr.length}）：${arr.slice(0, max).map(row).join('；')}${arr.length > max ? '；…' : ''}`) }
      add('⚠️ 异常', changed(b.problem))
      add('✅ 新完成/有变化（7天内）', recentDoneChanged)
      add('🏃 在跑有变化', changed(b.doing))
      add('📋 待办有变化', changed(b.todo))
      add('⏸ 暂停有变化', changed(b.paused))
      lines.push(`其他未变化：异常 ${b.problem.length - changed(b.problem).length}、在跑 ${b.doing.length - changed(b.doing).length}、暂停 ${b.paused.length - changed(b.paused).length}、待办 ${b.todo.length - changed(b.todo).length}、旧完成/未变化完成 ${b.done.length - recentDoneChanged.length}（不重复列出，任务页可查）`)
      return lines.join('\n')
    }
    return `（对比上次汇报：${since} · 🆕新增 🔄有变化 ⏸无变化）\n` + [
      `⏳ 等待你决策（${b.wait.length}）：${titles(b.wait)}`,
      `🏃 在跑（${b.doing.length}）：${titles(b.doing)}`,
      `⏸ 已暂停（${b.paused.length}）：${pausedTitles(b.paused)}`,
      `⚠️ 遇到问题（${b.problem.length}）：${problems}`,
      `✅ 已完成（${recentDoneVisible.length}）：${titles(recentDoneVisible)}`,
      `📋 待办（${b.todo.length}）：${titles(b.todo)}`,
    ].join('\n')
  }
  const REPORT_GUIDE_BODY = [
    '【汇报规范 · 必须遵守（清单卡片版式 + 白话内容）】仅用于任务巡检/任务看板/了解你等正式汇报；纯闲聊、简单确认不要套用本模板，没有任务快照时不要凭空编卡。正式汇报=一句话结论（最要紧的事、要不要老板做什么）+ 最多 4 张 dzg-card 重点卡（等你决定/异常优先）+ 简短清单列其余；不要默认输出大段 Markdown 表格，只有老板明确要求对比表时才用表格。',
    '',
    '🫡 大总管 · {MM-DD HH:mm}',
    '{一句话结论}',
    '',
    '```dzg-card',
    '{"kind":"decision","taskId":"task-xxx","title":"{任务标题}","meta":"{agent} · 已{耗时}","body":"{一句话现状}","actions":[{"label":"{按钮短句，如 验收通过，没问题}","status":"done","resultSummary":"{确认内容}"},{"label":"{按钮短句，如 有问题，需要调整}","status":"doing","nextStep":"{下一步具体做什么}"}]}',
    '```',
    '（每张卡独立围栏、一行合法 JSON，字段仅 kind/taskId/title/meta/body/next/actions；kind=decision|problem|done|doing|paused|todo|insight|habit|agent|note；actions 最多 2 个对象，每项 {"label":"按钮短句","status":"todo|doing|waiting|review|paused|done","nextStep":"可选","resultSummary":"可选"}；点击按钮会直接更新 taskId 对应任务的状态/下一步/结果摘要，不发消息、不调用模型；凡是带 actions 的卡片必须填任务快照里的真实 taskId，不能编造（taskId 取快照行首 id）；纯信息卡或没有对应任务时不要给 actions；按钮 label 只写可直接选择的短句与后果，不要写“点按钮/点击选项”等指令；卡片正文不出现三重反引号）',
    '- 卡片按钮语义（按此映射）：验收通过/确认完成→status=done（可给 resultSummary）；有问题/要调整/继续推进→status=doing（nextStep 写清下一步）；继续等待/等条件→status=waiting 或 paused（可写 nextStep）；不确定或无对应任务就不给按钮，绝不编造 taskId；按钮只改任务状态，不向会话发消息、不耗 token。',
    '',
    '分节与规则：',
    '- **⏳ 等你决定**：waiting/review 全部列出（前 4 条用卡片，其余 `- **标题**（agent，耗时）：现状；👉 A… B…`）；**⚠️ 异常**全部列出（problem 卡带 next）；**✅ 新完成**只写本轮带 🆕/🔄 的；**🏃 在跑**每任务一行（标题/agent/已耗时/🆕🔄⏸/最近进展≤40字或下一步）；**⏸ 已暂停**单列写恢复条件≤30字，不催不建议；**📋 待办**一行一个。空节省略；少用竖线/大表格；关键数字≤2个，日志/命令/PID/长错误码放档案；证据不足标「待核实」。',
    '- 时间节点照快照「耗时已/共 X」写；没有写「—」不瞎编；缺节点先补（dazongguan_task update 填 startedAt/due/nextAt/nextNode，或档案带上）。',
    '- 状态归属：任务状态以看板为准，不用洞察覆盖；等你决定只放真需老板拍板/验收的，paused 只放 status=paused。',
    '- 【派活/推进·续接优先】同一任务回原负责 agent 原会话续接（dispatch action=agents 看归口→send 带 session），不得改派；原会话过长才在原 agent 新建并附总结/目录/文档/验收。',
    '- 在跑带「⏳ 可能停滞 N 小时」必须核实并处置：能推进的派活；条件未达改 paused+resumeWhen；不值得做改 done；报表写处置结果。',
    '- 收到 [大总管 · 新结果] 必须立刻在本会话向老板报告结果（结论先行、标来源），不得压成“已完成”。',
    '- 输出不了合法 dzg-card 时用引用块卡片（> **标题** · agent / > 现状 / > 👉 A… B…）；没有卡片能力用短清单，绝不能退回大表格。',
    '',
    '🗂 全部任务与档案：插件 → 大总管 → 任务',
  ].join('\n')
  const REPORT_GUIDE = [PLAIN_GUIDE, REPORT_GUIDE_BODY].join('\n\n')

  // 该会话下一步会收到 habitInjectionPreStep 的常驻规则（说人话规范 + 报表规范 + 习惯）时，
  // 发送的消息就不再重复携带同一份规范。非 owner / 未 ready 时仍按旧行为自带完整规范。
  function isGuidanceTarget(sid, conf = store.loadSettings()) {
    if (!sid) return false
    if (onboardingStageOf(conf) !== 'ready') return false
    if (sid === conf.channels?.sessionId) return true
    const activation = getOwnerActivation(store.loadState())
    return !!(activation?.phase === OWNER_ACTIVATION_PHASE.SWITCHING && activation.candidateSessionId === sid)
  }
  // 常驻规则优先走 DSH 的 systemPrompt section：同一个 section name 只在首次/变更时写入系统提示，
  // 不再每个模型步骤追加一条 user/message（旧 pre-step 注入会随步骤累积进会话历史）。
  let promptGuidanceActive = false
  let promptGuidanceService = null
  let promptGuidanceDispose = null
  function ownerGuidanceText() {
    let habits = ''
    try { habits = buildHabitsInjection(store.loadLedger(), store.loadHabits()) } catch { habits = '' }
    return [PLAIN_ALL_GUIDE, REPORT_GUIDE_BODY, SHARED_MEMORY_WRITE_BOUNDARY, habits].filter(Boolean).join('\n\n')
  }
  function ownerGuidanceForSession(sid) {
    let target = false
    try { target = isGuidanceTarget(sid) } catch { target = false }
    if (!target) return ''
    try { return ownerGuidanceText() } catch { return [PLAIN_ALL_GUIDE, REPORT_GUIDE_BODY, SHARED_MEMORY_WRITE_BOUNDARY].join('\n\n') }
  }
  function installOwnerGuidanceSection(scopeCtx) {
    let sp = null
    try { if (typeof scopeCtx?.get === 'function') sp = scopeCtx.get('systemPrompt') } catch { sp = null }
    if (!sp) { try { sp = scopeCtx?.systemPrompt || null } catch { sp = null } }
    if (!sp?.section) return false
    if (promptGuidanceActive && promptGuidanceService === sp) return true
    if (promptGuidanceDispose) {
      try { promptGuidanceDispose() } catch { /* old service already gone */ }
      promptGuidanceDispose = null
      promptGuidanceActive = false
      promptGuidanceService = null
    }
    try {
      const install = () => {
        const dispose = sp.section({
          name: 'dazongguan:owner-guidance',
          order: 9500,
          interpolate: false,
          replacement: '【大总管 · 常驻规则更新】以下是当前完整规则（以此为准）：',
          retirement: '【大总管 · 常驻规则】这些规则不再适用于当前会话。',
          text: (context) => ownerGuidanceForSession(context?.session?.id),
        })
        promptGuidanceService = sp
        promptGuidanceDispose = typeof dispose === 'function' ? dispose : null
        promptGuidanceActive = true
        try { store.appendAudit({ type: 'owner_guidance_section_active', name: 'dazongguan:owner-guidance', order: 9500 }) } catch {}
        return () => {
          try { if (typeof dispose === 'function') dispose() } finally {
            if (promptGuidanceService === sp) {
              promptGuidanceDispose = null
              promptGuidanceActive = false
              promptGuidanceService = null
            }
          }
        }
      }
      if (typeof scopeCtx.effect === 'function') scopeCtx.effect(install)
      else install()
      return true
    } catch (e) {
      try { store.appendAudit({ type: 'owner_guidance_section_error', error: String(e?.message || e).slice(0, 160) }) } catch {}
      return false
    }
  }

  function reportSuffix(now, snapOut = null, ownerHasPersistentGuide = false, { compact = false } = {}) {
    const head = '【当前任务看板 · 数据快照】\n' + taskBoardSnapshot(now, snapOut, { compact })
    return ownerHasPersistentGuide ? head + '\n\n（按常驻【汇报规范】用大白话清单/卡片汇报）' : head + '\n\n' + REPORT_GUIDE
  }
  function commitTaskBoardReport(snap) {
    if (!snap || !snap.stamps) return
    const st = store.loadState()
    st.lastTaskReport = snap.stamps
    st.lastTaskReportAt = snap.at
    store.saveState(st)
  }

  function buildSessionMessage(events, now = Date.now(), snapOut = null, ownerHasPersistentGuide = false) {
    return `[大总管 · 巡检] ${new Date(now).toLocaleString('zh-CN')} 这次发现 ${events.length} 条值得说的事项：\n\n${buildDigestText(events, now)}\n\n${reportSuffix(now, snapOut, ownerHasPersistentGuide)}\n\n请用「大总管」的口吻、大白话向老板汇报这次发现（📌 其他要关注 里写这次发现的事项）；不要替老板做决定。`
  }

  // 每批投递后弹一条 Windows toast 汇总（A1 + toast；不逐条轰炸）
  async function toastBatch(added, settings, label = '巡检') {
    try {
      if (!added || !added.length || settings.channels?.windowsToast === false) return
      const top = added.slice(0, 3).map((e) => e.title || '').filter(Boolean).join('；')
      const tr = await notifyWindows(`大总管 · ${label} · ${added.length} 条新事项`, top.slice(0, 180))
      store.appendAudit({ type: 'toast', label, count: added.length, ok: !!tr?.ok, error: tr && !tr.ok ? String(tr.error || '').slice(0, 120) : undefined })
    } catch (e) { store.appendAudit({ type: 'toast_error', error: String(e?.message || e).slice(0, 120) }) }
  }

  // Deliver one batch of newly added events to the bound 大总管 session (A1).
  async function deliverBatch(added, trigger, settings, now) {
    const sid = trigger.params?.sessionId || settings.channels.sessionId
    if (!sid) { store.appendAudit({ type: 'deliver_error', triggerId: trigger.id, error: '未配置投递会话 sessionId' }); return false }
    try {
      const snap = {}
      await deliverToSession(sid, buildSessionMessage(added, now, snap, isGuidanceTarget(sid)))
      commitTaskBoardReport(snap)
      for (const ev of added) { store.updateEvent(ev.id, { delivered: true, delivery: 'session' }); ev.delivered = true }
      await toastBatch(added, settings, '巡检')
      return true
    } catch (e) {
      store.appendAudit({ type: 'deliver_error', triggerId: trigger.id, error: String(e?.message || e).slice(0, 160) })
      return false
    }
  }

  // ── source collection ────────────────────────────────────────────────────
  // v3：插件不再自己抓取邮件/新闻/社交来源 —— 只做「发现 + 判断 + 调度 + 提醒」。
  // 这里只保留「了解你」（读本地会话 → 工作项/习惯/Agent 一览），其余来源交给 agent 自己。
  async function collectCandidates(scope, settings, opts = {}) {
    const errors = {}
    let insightNote = ''
    const s = settings.sources
    if (scope === 'session' && s.session) {
      try {
        const now = Date.now()
        const lg = store.loadLedger()
        const curDays = rangeDays(settings.analysisRange || '7d')
        if (lg.job?.status === 'running') {
          // 正在跑时不再另起新 job（会与后台循环互相覆盖）；范围变了只打标记，让当前循环安全切到新范围
          if (lg.job.days !== undefined && Number(lg.job.days) !== Number(curDays)) {
            const cur = store.loadLedger()
            if (cur.job?.status === 'running') { cur.job.restartDays = curDays; cur.job.updatedAt = Date.now(); store.saveLedger(cur) }
            insightNote = `正在了解你（${lg.job.done || 0}/${lg.job.total || 0}）；当前批次结束后会按新范围重跑`
          } else insightNote = `正在了解你（${lg.job.done || 0}/${lg.job.total || 0}）`
        } else {
          const prep = await prepareInsight(store, settings, now)
          for (const [k, v] of Object.entries(prep.errors || {})) errors[`insight:${k}`] = String(v)
          if (prep.warnings && Object.keys(prep.warnings).length) {
            try { store.appendAudit({ type: 'insight_source_warning', warnings: prep.warnings }) } catch { /* ignore */ }
          }
          if (prep.need.length > 0) {
            const job = freshInsightJobFor(prep.need, prep.days, now)
            const curJ0 = store.loadLedger()
            // 不改 ledger.days：任务未完成前保持旧范围，后台每轮 prepareInsight 才会继续全量读新范围（否则增量读会漏掉队列里的老会话）
            store.saveLedger({ ...curJ0, sessions: { ...(curJ0.sessions || {}), ...prep.cache }, job })
            store.appendAudit({ type: 'insight_job_started', total: prep.need.length, days: prep.days })
            insightNote = `开始分析 ${prep.need.length} 个会话（后台进行，可看进度）`
            void insightJobLoop()
          } else {
            const ledger = await finalizeInsight({ llm, settings, store, now, audit: (e) => store.appendAudit(e) })
            const outcome = await deliverInsightOutcome(ledger, now)
            insightNote = outcome.learning ? '正在整理给你看的了解报告' : `更新 ${(ledger.items || []).length} 个工作项（已发汇总到会话，不进收件箱）${outcome.watchNote}`
          }
        }
      } catch (e) {
        errors.insight = String(e?.message || e).slice(0, 160)
        store.appendAudit({ type: 'insight_error', error: String(e?.message || e).slice(0, 160) })
      }
    }
    return { items: [], errors, note: insightNote }
  }

  // ── 了解你：汇总投递（不进收件箱） + 后台任务（首次全量 / 增量） ─────────
  async function deliverInsightSummary(ledger, now) {
    try {
      const settings = store.loadSettings()
      const sid = settings.channels?.sessionId
      const ownerHasPersistentGuide = isGuidanceTarget(sid)
      const list = ledger.items || []
      const pending = dossierPending(ledger, settings)
      // 新结果 → 先让大总管在本会话向老板报告（老板 2026-12-24 确认：在大总管会话里报告）
      const rawNewResults = Array.isArray(ledger.newResults) ? ledger.newResults : []
      const { fresh: freshResults, stale: staleResults } = filterStaleNewResults(rawNewResults, ledger.sessions || {}, now)
      const { visible: allNewResults, observed: observedResults } = filterObservedNewResults(store.loadTasks(), ledger.items || [], freshResults, settings)
      const droppedResults = [...staleResults, ...observedResults]
      if (droppedResults.length) {
        try {
          const latest = store.loadLedger()
          const dropKeys = new Set(droppedResults.map((x) => x.key))
          const rest = (Array.isArray(latest.pendingResults) ? latest.pendingResults : []).filter((r) => r && !dropKeys.has(r.key))
          store.saveLedger({ ...latest, newResults: rest, pendingResults: rest })
          if (staleResults.length) store.appendAudit({ type: 'insight_results_stale_dropped', count: staleResults.length, keys: staleResults.map((x) => x.key).slice(0, 12) })
          if (observedResults.length) store.appendAudit({ type: 'insight_results_observe_skipped', count: observedResults.length, keys: observedResults.map((x) => x.key).slice(0, 12), tasks: [...new Set(observedResults.map((x) => x.task))].slice(0, 6) })
        } catch { /* ignore */ }
      }
      const { batch: newResults, remaining: overflowResults } = batchNewResults(allNewResults, 5) // 每条消息最多报 5 条，溢出保留在 pendingResults 下一轮继续（防一次灌爆大总管上下文）
      let sentResults = false
      if (newResults.length) {
        if (sid) {
          const rl = [`[大总管 · 新结果] ${new Date(now).toLocaleString('zh-CN')} 了解你时发现 ${newResults.length} 条新产出的结果——请立刻在这个会话里用大白话向老板报告（每条先给一句结论、说清对老板有什么用，标出来源会话；不要只写“已完成”），报告后再更新对应任务档案：`]
          if (overflowResults > 0) rl.push(`（另有 ${overflowResults} 条新结果排在下一轮继续报告）`)
          rl.push('')
          for (const r of newResults) rl.push(`- 《${r.task}》（${r.agent || 'agent'}）：${r.result}${r.sessionTitle ? `（来源会话：${r.sessionTitle}）` : ''}`)
          if (!ownerHasPersistentGuide) rl.push('', PLAIN_ALL_GUIDE)
          await deliverToSession(sid, rl.join('\n'))
          store.appendAudit({ type: 'insight_results_delivered', count: newResults.length, remaining: overflowResults, tasks: [...new Set(newResults.map((x) => x.task))].slice(0, 6) })
          sentResults = true
          try {
            const deliveredKeys = new Set(newResults.map((x) => x.key))
            const latest = store.loadLedger()
            const rest = (Array.isArray(latest.pendingResults) ? latest.pendingResults : allNewResults).filter((r) => r && !deliveredKeys.has(r.key))
            store.saveLedger({ ...latest, newResults: rest, pendingResults: rest }) // 只清已送达的；溢出/新到的留着下一轮
          } catch { /* ignore */ }
        } else store.appendAudit({ type: 'insight_results_skip', reason: 'no sessionId', count: allNewResults.length })
      }
      if (pending.length) {
        // v4：洞察发现任务 → 交给大总管「深读」并写任务档案；档案没建档前不许当事实汇报
        const lines = []
        lines.push(`[大总管 · 任务调研] 了解你后更新了台账（${new Date(now).toLocaleString('zh-CN')}）：${list.length} 个工作项，其中 ${pending.length} 个任务需要补时间节点 / 建档 / 更新档案。`)
        lines.push('')
        for (const p of pending) {
          const it = p.item
          if (it) {
            const cwd = (it.groups || []).map((g) => String(g).split('::')[1] || '').filter(Boolean)[0] || ''
            lines.push(`- ${p.task.id} 《${it.title}》${p.kind === 'new' ? '【未建档】' : p.kind === 'time' ? '【补时间节点】' : '【有变动】'} — ${String(it.summary || '').slice(0, 160)}`)
            lines.push(`  线索：会话 ${it.sessionCount || 0} 个；目录 ${cwd || '-'}；${(it.samples || []).length ? '样例：' + String(it.samples[0]).slice(0, 80) : ''}`)
          } else {
            lines.push(`- ${p.task.id} 《${p.task.title}》【补时间节点】— 负责 ${p.task.agent || '未标注'}；当前：${String(p.task.nextStep || p.task.notes || '').slice(0, 120)}`)
          }
        }
        lines.push('')
        lines.push('请逐个任务深入调研，补齐任务档案（不要只看上面这几句摘要）：')
        lines.push('1. 先 dazongguan_dossier action=get 看有没有旧档案；')
        lines.push('2. 用工具找证据：session_search 搜会话原文；read/grep 读项目里的 README/PRD/设计文档/CHANGELOG/代码；pwsh 看 git log、git diff、文件、端口/服务状态；')
        lines.push('3. 再 dazongguan_dossier action=write 写回档案：origin 初衷（老板为什么做）、requirements 需求（做什么、范围）、design 设计（方案/架构/关键决策）、changes 变动（最近改了什么、现在到哪）、startedAt 开始时间、due 截止/计划完成、nextAt 下一节点时间、nextNode 下一节点做什么（时间节点必须补，没有明确日期的写「待定」）、criteria 完成标准（[{text, check:"auto"|"boss"}]，auto=可客观验证 如测试全绿/文件存在/服务 200，boss=必须老板确认 如画面好不好看/需求取舍）、sources 出处（文件路径/会话 id/命令）。')
        lines.push('原始 agent 没有对应文档也要根据你读到的证据自己归纳出这四节；每条结论要带出处，拿不准的写「待核实」，不要编。')
        lines.push('若某任务是【补时间节点】：已有档案就 get 后重写时带上 startedAt（开始时间）/ due（截止或计划完成）/ nextAt（下一节点时间）/ nextNode（下一节点做什么）；没有档案的任务（非洞察任务）直接用 dazongguan_task action=update 填这四项。时间要有依据或合理计划，确实没有就写「待定」，不要瞎编。')
        lines.push('档案没写完的任务，不能向老板当事实汇报、不能自动推进。')
        lines.push('写档案和任务备注时也按上面的「说人话」规范：先用白话讲清为什么做/要做什么/做到哪一步；必须出现的技术词当场解释，原始日志、命令、路径、报错原文放「出处」或明确标出的技术细节，不要直接堆正文。')
        lines.push('全部写完后，用一两句大白话告诉老板：已建档/更新了哪几个任务、对老板有什么意义。')
        if (!ownerHasPersistentGuide) lines.push('', PLAIN_ALL_GUIDE)
        const text = lines.join('\n')
        if (!sid) { store.appendAudit({ type: 'insight_deliver_skip', reason: 'no sessionId' }); return false }
        await deliverToSession(sid, text)
        store.appendAudit({ type: 'dossier_research_requested', count: pending.length, ids: pending.map((p) => p.task.id) })
        return true
      }
      if (sentResults) return true
      if (ledger._noChanges) { store.appendAudit({ type: 'insight_deliver_skip', reason: 'no changes' }); return false }
      // 状态以任务看板（大总管/老板权威）为准，不再用洞察 LLM 的 item.status 播报（避免两套状态打架）
      const { cont, wait, pausedList, done } = insightSummaryLists(list, store.loadTasks()) // 已归档任务不进汇总播报
      const habits = store.loadHabits()
      const active = (habits.habits || []).filter((h) => h.status !== 'retired')
      const lines = []
      lines.push(`[了解你 · ${new Date(now).toLocaleString('zh-CN')}] 台账已更新（不进收件箱）：在跑/待办 ${cont.length} 项 · 等你决定 ${wait.length} 项 · 已暂停 ${pausedList.length} 项 · 已完成 ${done.length} 项。`)
      if (cont.length) lines.push(`在跑/待办：${cont.map((x) => x.title).join('；')}`)
      if (wait.length) lines.push(`等你决定：${wait.map((x) => x.title).join('；')}`)
      if (pausedList.length) lines.push(`已暂停（等条件/等硬件/等结果，不催不派活）：${pausedList.map((x) => x.title).join('；')}`)
      if (done.length) lines.push(`已完成（可归档）：${done.map((x) => x.title).join('；')}`)
      if (active.length) lines.push(`用户习惯 ${active.length} 条：${habitsBrief(habits, 5)}`)
      lines.push('')
      const snap = {}
      lines.push(reportSuffix(now, snap, ownerHasPersistentGuide))
      lines.push('')
      lines.push('详细台账见「了解你」页；请按上面的汇报规范，用「大总管」的口吻、大白话卡片/清单向老板汇报这次了解的结果。')
      const text = lines.join('\n')
      if (!sid) { store.appendAudit({ type: 'insight_deliver_skip', reason: 'no sessionId' }); return false }
      await deliverToSession(sid, text)
      commitTaskBoardReport(snap)
      store.appendAudit({ type: 'insight_delivered', items: list.length })
      return true
    } catch (e) {
      store.appendAudit({ type: 'insight_deliver_error', error: String(e?.message || e).slice(0, 160) })
      return false
    }
  }

  // ── 首次「了解你」：自我介绍、等待回执、了解报告，均由引擎直接给文字（不调模型） ──
  async function sendLearningReportPrompt(sid, pending) {
    await deliverToSession(sid, `[大总管 · 了解报告] ${pending.nonce}\n请把这份关于老板的了解报告完整、原样地用在上一条回复里。`)
    const st = store.loadState()
    if (st.learningReportPending && st.learningReportPending.nonce === pending.nonce) {
      st.learningReportPending.sentAt = Date.now()
      store.saveState(st)
    }
  }

  async function deliverLearningReport(ledger, now = Date.now()) {
    const settings = store.loadSettings()
    const sid = settings.channels?.sessionId
    if (!sid) {
      store.appendAudit({ type: 'learning_report_skip', reason: 'no_session_id' })
      return false
    }
    if (store.loadState().learningReportPending) return true
    const text = buildLearningReport({ ledger, habits: store.loadHabits(), days: Number(ledger.days) || rangeDays(settings.analysisRange || '7d'), now })
    const nonce = 'LG-' + crypto.randomUUID()
    const pending = { nonce, text, createdAt: now, sentAt: 0 }
    const st = store.loadState()
    st.learningReportPending = pending
    store.saveState(st)
    try {
      await sendLearningReportPrompt(sid, pending)
      store.appendAudit({ type: 'learning_report_queued' })
      return true
    } catch (e) {
      const st2 = store.loadState()
      if (st2.learningReportPending && st2.learningReportPending.nonce === nonce) { delete st2.learningReportPending; store.saveState(st2) }
      store.appendAudit({ type: 'learning_report_delivery_error', error: String(e?.message || e).slice(0, 160) })
      return false
    }
  }

  async function postLearningWork(now = Date.now()) {
    try {
      const settings = store.loadSettings()
      let watchCount = 0
      try {
        const wb = await proactive.ensureInitialWatches(settings, now)
        watchCount = Number(wb?.count) || 0
      } catch (e) { store.appendAudit({ type: 'learning_watch_seed_error', error: String(e?.message || e).slice(0, 160) }) }
      const ledger = store.loadLedger()
      await deliverInsightSummary(ledger, Date.now())
      store.appendAudit({ type: 'learning_post_work_started', watchCount })
    } catch (e) { store.appendAudit({ type: 'learning_post_work_error', error: String(e?.message || e).slice(0, 160) }) }
  }

  async function deliverInsightOutcome(ledger, now = Date.now()) {
    syncInsightTasks(ledger)
    const settings = store.loadSettings()
    if (onboardingStageOf(settings) === 'learning') {
      const ok = await deliverLearningReport(ledger, now)
      store.appendAudit({ type: 'insight_updated', items: (ledger.items || []).length, sessions: ledger.sessionCount, learning: true, reportQueued: ok })
      return { learning: true, watchNote: '', reportQueued: ok }
    }
    await deliverInsightSummary(ledger, now)
    let watchNote = ''
    try {
      const wb = await proactive.ensureInitialWatches(settings, now)
      if (wb?.count) watchNote = `；自动生成 ${wb.count} 条初始关注`
    } catch { /* ignore：初始化关注失败不影响洞察 */ }
    store.appendAudit({ type: 'insight_updated', items: (ledger.items || []).length, sessions: ledger.sessionCount })
    return { learning: false, watchNote }
  }

  function syncInsightTasks(ledger) {
    try {
      const r = syncTasksFromLedger(store.loadTasks(), ledger)
      if (r.changed) store.saveTasks(r.tasks)
      store.appendAudit({ type: 'insight_tasks_synced', items: (ledger.items || []).length, changed: r.changed })
    } catch (e) { store.appendAudit({ type: 'insight_tasks_error', error: String(e?.message || e).slice(0, 160) }) }
  }

  let insightJobActive = false
  let suggestionFlushActive = false
  async function insightJobLoop() {
    if (insightJobActive) return
    insightJobActive = true
    try {
      for (let i = 0; i < 1000; i++) {
        const settings = store.loadSettings()
        const lg = store.loadLedger()
        if (lg.job?.status !== 'running') break
        const now = Date.now()
        const prep = await prepareInsight(store, settings, now)
        // prepare 是异步读取；期间可能改了范围或打上重启标记，重新读最新 job 防覆盖
        const freshLg = store.loadLedger()
        if (freshLg.job?.status !== 'running') break
        let job0 = { ...freshLg.job }
        const wantNow0 = rangeDays(store.loadSettings().analysisRange || '7d')
        if (Number(prep.days) !== Number(wantNow0)) {
          if (job0.restartDays !== wantNow0) { job0.restartDays = wantNow0; job0.updatedAt = Date.now(); store.saveLedger({ ...freshLg, job: job0 }) }
          continue
        }
        if (insightJobRestartNeeded(job0, wantNow0)) {
          // 不拿旧队列覆盖新范围：为当前范围重开 job（旧队列的缓存已保存在 ledger.sessions）
          const job = freshInsightJobFor(prep.need, prep.days, now)
          const cur = store.loadLedger()
          store.saveLedger({ ...cur, sessions: { ...(cur.sessions || {}), ...prep.cache }, job })
          store.appendAudit({ type: 'insight_job_restarted', fromDays: job0.days ?? null, toDays: prep.days, total: job.total })
          continue
        }
        if (!Array.isArray(job0.queue)) {
          // 兼容旧 job / 重载后续跑 / 改范围后重建：用当前未摘要的会话重建队列
          job0.queue = prep.need.map((s) => s.key)
          job0.total = (Number(job0.done) || 0) + job0.queue.length
        }
        if (!job0.queue.length) {
          const job = { ...job0, phase: 'merge', updatedAt: now }
          const curJ1 = store.loadLedger()
          store.saveLedger({ ...curJ1, sessions: { ...(curJ1.sessions || {}), ...prep.cache }, job })
          const ledger = await finalizeInsight({ llm, settings, store, now, audit: (e) => store.appendAudit(e) })
          const outcome = await deliverInsightOutcome(ledger, Date.now())
          const afterDays = rangeDays(store.loadSettings().analysisRange || '7d')
          if (!outcome.learning && Number(ledger.days || prep.days) !== Number(afterDays)) {
            const afterLg = store.loadLedger()
            store.saveLedger({ ...afterLg, job: { status: 'running', phase: 'summarize', startedAt: Date.now(), updatedAt: Date.now(), days: afterDays } })
            store.appendAudit({ type: 'insight_job_restarted', fromDays: ledger.days || prep.days, toDays: afterDays, total: null })
            continue
          }
          break
        }
        const keys = job0.queue.slice(0, 8)
        const byKey = new Map(prep.sessions.map((s) => [s.key, s]))
        const batch = keys.map((k) => byKey.get(k)).filter(Boolean)
        const cache = prep.cache
        const n = batch.length ? await summarizeSessions({ llm, sessions: batch, cache, audit: (e) => store.appendAudit(e) }) : 0
        // summarize 可能跑几分钟：期间改范围/要求重启时不要写回旧 job 队列
        const latest1 = store.loadLedger()
        if (latest1.job?.status !== 'running') break
        const wantNow1 = rangeDays(store.loadSettings().analysisRange || '7d')
        if (insightJobRestartNeeded(latest1.job, wantNow1)) {
          const j = { ...latest1.job }
          if (j.restartDays === undefined || Number(j.restartDays) !== wantNow1) j.restartDays = wantNow1
          j.updatedAt = Date.now()
          store.saveLedger({ ...latest1, sessions: { ...(latest1.sessions || {}), ...cache }, job: j })
          store.appendAudit({ type: 'insight_restart_requested', toDays: wantNow1 })
          continue
        }
        if (batch.length && n === 0) {
          const fails = (Number(latest1.job?.failBatches) || 0) + 1
          if (fails >= 3) {
            const retryCount = Number(latest1.job?.retryCount) || 0
            const nextRetryAt = retryCount < INSIGHT_MAX_RETRIES ? Date.now() + insightRetryDelay(retryCount) : 0
            store.saveLedger({ ...latest1, job: { ...(latest1.job || {}), status: 'error', error: '会话摘要失败（LLM 无输出，已重试 3 轮）', updatedAt: Date.now(), failBatches: fails, retryCount, nextRetryAt } })
            store.appendAudit({ type: 'insight_job_error', error: 'summary failed after retries', retryCount, nextRetryAt })
            break
          }
          store.saveLedger({ ...latest1, job: { ...(latest1.job || {}), failBatches: fails, updatedAt: Date.now() } })
          store.appendAudit({ type: 'insight_summary_retry', fails })
          await new Promise((r) => setTimeout(r, 5000))
          continue
        }
        const rest = job0.queue.slice(keys.length)
        const job = { ...job0, status: 'running', phase: 'summarize', queue: rest, done: Math.max(0, (Number(job0.total) || 0) - rest.length), failBatches: 0, updatedAt: Date.now() }
        store.saveLedger({ ...latest1, sessions: { ...(latest1.sessions || {}), ...cache }, job })
        await new Promise((r) => setTimeout(r, 200))
      }
    } catch (e) {
      store.appendAudit({ type: 'insight_job_error', error: String(e?.message || e).slice(0, 160) })
      try {
        const lg = store.loadLedger(); const retryCount = Number(lg.job?.retryCount) || 0
        store.saveLedger({ ...lg, job: { ...(lg.job || {}), status: 'error', error: String(e?.message || e).slice(0, 160), updatedAt: Date.now(), retryCount, nextRetryAt: retryCount < INSIGHT_MAX_RETRIES ? Date.now() + insightRetryDelay(retryCount) : 0 } })
      } catch { /* ignore */ }
    } finally {
      insightJobActive = false
    }
  }

  // 洞察 job 失败（429/无输出/异常）不永久卡死：退避后在窗口内自动续跑剩余队列；成功/次数用尽/关闭则停。
  function maybeResumeInsightJob(now = Date.now()) {
    if (stopped || insightJobActive) return
    const settings = store.loadSettings()
    if (!settings.enabled || settings.llm?.enabled === false || onboardingStageOf(settings) !== 'ready') return
    if (maintenancePromise) return // 维护自身会启动并等待洞察，别抢跑
    const lg = store.loadLedger()
    const job = lg.job
    if (!job) return
    if (job.status === 'running') { void insightJobLoop(); return }
    if (job.status !== 'error') return
    const retryCount = Number(job.retryCount) || 0
    if (retryCount >= INSIGHT_MAX_RETRIES) return
    if (job.nextRetryAt && now < Number(job.nextRetryAt)) return
    const queueLen = Array.isArray(job.queue) ? job.queue.length : 0
    const hasWork = queueLen > 0 || job.phase === 'merge' || (Number(job.total) || 0) > (Number(job.done) || 0)
    if (!hasWork) return
    const nextRetryCount = retryCount + 1
    store.saveLedger({ ...lg, job: { ...job, status: 'running', phase: queueLen ? 'summarize' : (job.phase || 'summarize'), error: '', failBatches: 0, retryCount: nextRetryCount, nextRetryAt: 0, updatedAt: now } })
    try { store.appendAudit({ type: 'insight_job_auto_retry', retryCount: nextRetryCount, queue: queueLen }) } catch { /* ignore */ }
    void insightJobLoop()
  }

  // 已投递但长期未确认的旧事件自动归档（保留记录/审计；不动待确认、未送达或投递失败的事件）。
  function pruneOldEventsNow(now = Date.now()) {
    try {
      const cur = store.loadEvents()
      const st0 = store.loadState()
      // 已归档过的同一事件 id 若被扫描器重新入箱（旧版本还没记 archivedEventKeys），强制再归档一次并记 key，避免“归档后复活”存量。
      // 首次从最近审计迁移 archivedEventIds 到 state（只做一次），之后每 tick 无需再读/解析审计文件。
      let archivedIds = st0.archivedEventIds && typeof st0.archivedEventIds === 'object' ? { ...st0.archivedEventIds } : null
      if (!archivedIds) {
        archivedIds = {}
        try {
          for (const a of store.loadAudit(1200) || []) {
            if (a?.type !== 'events_auto_archived' || !Array.isArray(a.ids)) continue
            if (now - Number(a.ts || 0) > 7 * 86400000) continue
            for (const id of a.ids) archivedIds[String(id)] = Number(a.ts) || now
          }
        } catch { /* audit best-effort */ }
      }
      for (const k of Object.keys(archivedIds)) { if (now - Number(archivedIds[k] || 0) > 7 * 86400000) delete archivedIds[k] }
      const r = pruneDeliveredEvents(cur, { now, forceIds: Object.keys(archivedIds) })
      if (r.removedIds.length) {
        store.saveEvents(r.events)
        const st = store.loadState()
        const arch = { ...(st.archivedEventKeys && typeof st.archivedEventKeys === 'object' ? st.archivedEventKeys : {}) }
        for (const e of r.removed) { if (e && e.dedupeKey) arch[e.dedupeKey] = now }
        for (const k of Object.keys(arch)) { if (now - Number(arch[k] || 0) > 60 * 86400000) delete arch[k] }
        st.archivedEventKeys = arch
        for (const id of r.removedIds) archivedIds[String(id)] = now
        st.archivedEventIds = archivedIds
        store.saveState(st)
        store.appendAudit({ type: 'events_auto_archived', count: r.removedIds.length, ids: r.removedIds.slice(0, 20) })
      } else if (!st0.archivedEventIds) {
        const st = store.loadState(); st.archivedEventIds = archivedIds; store.saveState(st)
      }
      return r.removedIds.length
    } catch (e) {
      try { store.appendAudit({ type: 'events_prune_error', error: String(e?.message || e).slice(0, 120) }) } catch { /* ignore */ }
      return 0
    }
  }

  // ── 今日新会话/变更会话发现（E6 每轮；无 LLM，独立于摘要成败）─────────────────
  async function runSessionDiscoveryNow(now = Date.now(), { deliver = true } = {}) {
    const settings = store.loadSettings()
    let r
    try {
      r = await discoverSessionChanges({ store, settings, now })
    } catch (e) {
      const error = String(e?.message || e).slice(0, 160)
      try { store.appendAudit({ type: 'session_discovery_error', error }) } catch { /* ignore */ }
      return { ok: false, skipped: 'error', summary: '会话发现失败：' + error, error }
    }
    let added = []
    let deliveredOk = true
    let notifyError = ''
    if (r.candidates.length) {
      try {
        added = await ingest(r.candidates, { id: 'E6', action: 'A1', level: 'L1' }, settings, { now, deferAction: true })
      } catch (e) {
        notifyError = 'ingest: ' + String(e?.message || e).slice(0, 100)
        try { store.appendAudit({ type: 'session_discovery_notify_error', stage: 'ingest', error: notifyError }) } catch { /* ignore */ }
      }
    }
    // 通知基线只在对应事件确实入箱（新增或已存在）后写入；候选事件有稳定 dedupeKey，失败不会丢。
    try {
      const evs = store.loadEvents()
      const keys = new Set([...added.map((e) => e && e.dedupeKey), ...evs.map((e) => e && e.dedupeKey)].filter(Boolean))
      for (const c of r.candidates) {
        if (!keys.has(c.id)) continue
        const m = c.meta || {}
        markDiscoveryNotified(r.nextState, r.date, m.sessionKey, m.sig || '', now)
      }
      const st1 = store.loadState()
      st1.sessionDiscovery = r.nextState
      store.saveState(st1)
    } catch (e) { try { store.appendAudit({ type: 'session_discovery_state_error', error: String(e?.message || e).slice(0, 120) }) } catch { /* ignore */ } }
    if (deliver) {
      try {
        const pending = store.loadEvents().filter((e) => e && e.triggerId === 'E6' && e.status === 'new' && e.action === 'A1' && e.delivered !== true && String(e.dedupeKey || '').startsWith(SESSION_DISCOVERY_NOTIFY_PREFIX))
        const byId = new Map()
        for (const e of [...pending, ...added]) if (e && e.status === 'new' && e.action === 'A1') byId.set(e.id, e)
        const toSend = [...byId.values()].slice(0, 60)
        if (toSend.length) {
          deliveredOk = await deliverBatch(toSend, { id: 'E6', action: 'A1', level: 'L1', params: { sessionId: settings.channels?.sessionId || '' } }, settings, now)
          if (!deliveredOk) notifyError = notifyError || 'deliver_failed'
        }
      } catch (e) { deliveredOk = false; notifyError = notifyError || String(e?.message || e).slice(0, 100) }
    }
    try {
      store.appendAudit({
        type: 'session_discovery', date: r.date, sources: r.sources, scanned: r.scanned, subagentSkipped: r.subagentSkipped,
        today: r.today, newCount: r.newCount, renamedCount: r.renamedCount, updatedCount: r.updatedCount, completedCount: r.completedCount,
        unlinked: r.unlinked.map((x) => ({ key: x.key, title: String(x.title || '').slice(0, 60), agent: x.agent })).slice(0, 20),
        blindSpots: r.blindSpots, candidates: r.candidates.length, added: added.length, delivered: deliveredOk, ...(notifyError ? { notifyError } : {}),
      })
    } catch { /* ignore */ }
    return { ok: true, report: r, added, deliveredOk, summary: discoverySummaryText(r) }
  }

  // E6 每轮对账关注 ↔ DSH 日程；只写 watches.json 关联/同步暂停，不写 DSH 日程存储。
  function watchScheduleReport(now = Date.now()) {
    return reconcileWatchSchedules({ store, now, apply: false })
  }
  function watchScheduleNotice(now = Date.now()) {
    return watchScheduleShortNotice(watchScheduleReport(now))
  }
  function execHealthNow(now = Date.now()) {
    const settings = store.loadSettings()
    return computeExecHealth({ store, now, sessionId: settings.channels?.sessionId || '', dshHome: process.env.DSH_HOME || '' })
  }

  async function checkPendingSessions() {
    const sc = get('sessionController')
    if (!sc?.list) return []
    let list = []
    try { const r = await sc.list({}, AbortSignal.timeout(8000)); list = r?.items || [] } catch { return [] }
    const sorted = [...list].filter((x) => !x.blank && x.updatedAt).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 15)
    const out = []
    for (const s of sorted) {
      try {
        const st = await sc.state({ sessionId: s.sessionId }, AbortSignal.timeout(5000))
        if (st?.pendingInput?.length) {
          out.push({ id: hashId('pending', `${s.sessionId}:${st.pendingInput.join(',')}:${Math.floor(s.updatedAt / 60000)}`), kind: 'task', title: `会话在等你：${s.sessionId}`, summary: `待处理：${st.pendingInput.join('、')} · ${new Date(s.updatedAt).toLocaleString('zh-CN')}`, url: '', source: '会话状态', createdAt: Date.now(), score: 2.5 })
        }
      } catch { /* ignore one session */ }
    }
    return out
  }

  async function checkTrackedSessions() {
    const sc = get('sessionController')
    if (!sc?.state) return []
    const state = store.loadState()
    const tracked = state.trackedSessions || {}
    const out = []
    let changed = false
    for (const [sid, info] of Object.entries(tracked)) {
      try {
        const st = await sc.state({ sessionId: sid }, AbortSignal.timeout(5000))
        if (!st.running && info.status === 'running') {
          info.status = 'done'
          changed = true
          out.push({ id: hashId('job', sid + ':done'), kind: 'task', title: `任务会话结束：${info.title}`, summary: '会话已停止运行（可能完成或中断），点开查看结果。', url: '', source: '任务会话', createdAt: Date.now(), score: 2.2 })
        }
      } catch { /* ignore */ }
    }
    if (changed) { state.trackedSessions = tracked; store.saveState(state) }
    // E7 预筛：定时任务「即将执行」倒计时预告（60 分钟内每 5 分钟重申一次）不交给 LLM 判断——
    // 以前每条都调 llm.judge 且总被判 llm_skip（实测 2 小时 24 次白调）；到点/过期（sched-overdue）与任务结果仍照常通知。
    const sched = scanSchedules().filter((c) => !String(c.title || '').startsWith('定时任务即将执行：'))
    return [...out, ...sched]
  }

  // ── ingest ───────────────────────────────────────────────────────────────
  async function ingest(candidates, trigger, settings, opts = {}) {
    const now = opts.now || Date.now()
    const state = store.loadState()
    const existing = store.loadEvents()
    const seen = new Set(existing.filter((e) => now - (e.foundAt || e.createdAt || 0) < 7 * 86400000).map((e) => e.dedupeKey))
    // 自动归档过的旧事件：30 天内不再把同一可复现提醒（如过期的 DSH 定时任务）重新入箱刷屏。
    const archivedKeys = state.archivedEventKeys && typeof state.archivedEventKeys === 'object' ? state.archivedEventKeys : {}
    for (const [k, at] of Object.entries(archivedKeys)) { if (now - Number(at || 0) < 30 * 86400000) seen.add(k) }
    const sorted = [...(candidates || [])].filter((c) => c && c.title).sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))
    const added = []
    let llmUsed = 0
    const skippedNow = { ...(state.skippedCandidates || {}) }
    let skippedDirty = false
    const SKIP_TTL = 24 * 3600000

    for (const c of sorted) {
      const key = c.id || hashId('cand', (c.title || '') + (c.url || ''))
      if (seen.has(key)) continue
      if (skippedNow[key] && now - Number(skippedNow[key]) < SKIP_TTL) continue
      const level = trigger.level || 'L1'
      const mode = settings.levels[level] || 'auto'
      const status = mode === 'deny' ? 'denied' : mode === 'confirm' ? 'awaiting_confirm' : 'new'
      let score = Number(c.score) || 1
      const age = now - (c.createdAt || now)
      if (age <= 86400000) score += 0.8
      else if (age <= 3 * 86400000) score += 0.3
      c.score = Math.round(score * 100) / 100

      // LLM judgement for the top few candidates per run.
      let llmJudge = null
      // 权限级别已 deny 的候选不会被展示，绝不先花 LLM 判断钱
      if (mode !== 'deny' && settings.llm.enabled && opts.useLlm !== false && llmUsed < 3 && !c.noJudge && llm.budgetLeft(settings, store.loadState())) {
        try {
          llmJudge = await llm.judge(c)
          llmUsed += 1
          if (llmJudge && llmJudge.worth === false) {
            skippedNow[key] = now; skippedDirty = true
            store.appendAudit({ type: 'llm_skip', triggerId: trigger.id, title: c.title, reason: llmJudge.reason })
            continue
          }
          if (llmJudge && llmJudge.score != null) c.score = Math.round((c.score + llmJudge.score / 10) * 100) / 100
        } catch (e) {
          store.appendAudit({ type: 'llm_error', triggerId: trigger.id, error: String(e?.message || e).slice(0, 120) })
        }
      }

      const ev = {
        id: hashId('ev', `${key}:${trigger.id}`),
        dedupeKey: key,
        triggerId: trigger.id,
        kind: c.kind || 'watch',
        title: String(c.title).slice(0, 200),
        summary: String(c.summary || '').slice(0, 600),
        url: String(c.url || ''),
        source: String(c.source || ''),
        score: c.score,
        createdAt: c.createdAt || now,
        foundAt: now,
        status,
        level,
        action: opts.forceAction || trigger.action || 'A0',
        llm: llmJudge || undefined,
        meta: c.meta || undefined,
      }
      if (!store.addEvent(ev)) continue
      seen.add(key)
      added.push(ev)
      if (status === 'new' && ev.action !== 'A0' && opts.execute !== false && !opts.deferAction) {
        const r = await executeAction(ev, trigger, settings)
        store.updateEvent(ev.id, r.ok ? { delivered: true, delivery: r.detail } : { deliveryError: r.error })
        ev.delivered = r.ok; ev.delivery = r.detail; ev.deliveryError = r.error
      }
      store.appendAudit({ type: 'event_added', triggerId: trigger.id, eventId: ev.id, kind: ev.kind, title: ev.title, score: ev.score, status })
    }

    // 记下「LLM 判不值得」的候选（24h 内不再重复问），并清理过期记录；否则 E6/E7 每 5 分钟重问同一个
    for (const k of Object.keys(skippedNow)) { if (now - Number(skippedNow[k] || 0) > 7 * 86400000) { delete skippedNow[k]; skippedDirty = true } }
    if (skippedDirty) {
      const st = store.loadState()
      st.skippedCandidates = skippedNow
      store.saveState(st)
    }
    return added
  }

  // ── trigger runner ───────────────────────────────────────────────────────
  async function runSingleTaskWatch(watch, trigger, settings, now, manual = false) {
    const merged = trigger.params?.watch === 'all'
    const subId = merged ? (watch === 'pending' ? 'E6' : watch === 'jobs' ? 'E7' : 'E9') : trigger.id
    const sub = { ...trigger, id: subId, params: { ...(trigger.params || {}), watch } }
    if (watch === 'board') return { summary: await runTaskBoardWatch(sub, settings, now) }
    let items
    let failureClusters = []
    let watchAlerts = []
    if (watch === 'pending') {
      items = await checkPendingSessions()
      // 单条会话失败不单独入箱（不抢 LLM 评判名额、也不与聚合告警重复）；只有达到阈值的聚合告警才进入 items/ingest。
      const failureItems = []
      try {
        const oc = await scanOpencodeSessions()
        if (oc.ok) { for (const it of oc.items || []) { if (it?.meta?.sessionFailed === true) failureItems.push(it); else items.push(it) } }
        else store.appendAudit({ type: 'opencode_scan_error', error: oc.error })
      } catch (e) { store.appendAudit({ type: 'opencode_scan_error', error: String(e?.message || e).slice(0, 120) }) }
      // 其他 agent 的会话失败扫描（DSH：turn/end error；Hermes：明确的失败/异常结束原因）。扫描出错不影响其它检查。
      try { failureItems.push(...scanDshFailedSessions(now, 1)) } catch (e) { try { store.appendAudit({ type: 'dsh_session_scan_error', error: String(e?.message || e).slice(0, 120) }) } catch { /* ignore */ } }
      try { failureItems.push(...await scanHermesFailedSessions(now, 1)) } catch (e) { try { store.appendAudit({ type: 'hermes_session_scan_error', error: String(e?.message || e).slice(0, 120) }) } catch { /* ignore */ } }
      // 任意 agent：近 30 分钟 ≥3 个唯一会话失败 → 每个 agent 各自聚合成一条高优先级告警（noJudge 绕过逐条 LLM 过滤）。
      // 冷却只在告警事件确实入箱/已存在后写入（见 ingest 之后），入箱/投递失败不浪费冷却。
      try {
        const st0 = store.loadState()
        const prevMap = st0.agentFailAlertAt && typeof st0.agentFailAlertAt === 'object' ? { ...st0.agentFailAlertAt } : {}
        // 兼容旧版本只记录 opencode 冷却时间的 state
        if (!prevMap.opencode && Number(st0.opencodeFailAlertAt) > 0) prevMap.opencode = Number(st0.opencodeFailAlertAt)
        const clusters = buildAgentFailureAlerts(failureItems, { now, lastAlertAt: prevMap })
        if (clusters.length) { failureClusters = clusters; items.push(...clusters) }
      } catch (e) { try { store.appendAudit({ type: 'agent_failure_alert_error', error: String(e?.message || e).slice(0, 120) }) } catch { /* ignore */ } }
      // 关注查看任务超 24 小时仍未回写：提醒一次（避免每天悄悄复用旧任务）；写回后任务归档，不再提醒。
      try {
        const tks = store.loadTasks(); const ws = store.loadWatches()
        const alerts = buildWatchTimeoutAlerts(tks, ws.items || [], { now })
        if (alerts.length) { watchAlerts = alerts; items.push(...alerts) }
      } catch (e) { try { store.appendAudit({ type: 'watch_timeout_reminder_error', error: String(e?.message || e).slice(0, 120) }) } catch { /* ignore */ } }
    } else {
      items = await checkTrackedSessions()
    }
    const defer = sub.action === 'A1'
    const added = await ingest(items, sub, settings, { manual, now, deferAction: defer })
    let summary = ''
    let deliveryOk = true
    if (defer) {
      const pendingEvents = store.loadEvents().filter((e) => e && e.triggerId === sub.id && e.status === 'new' && e.action === 'A1' && e.delivered !== true)
      const byId = new Map()
      for (const e of [...pendingEvents, ...added]) if (e && e.status === 'new' && e.action === 'A1') byId.set(e.id, e)
      const toSend = [...byId.values()].slice(0, 60)
      if (toSend.length) { deliveryOk = await deliverBatch(toSend, sub, settings, now); if (!deliveryOk) summary = `发现 ${added.length} 条；投递失败（下轮重试）` }
    }
    if (failureClusters.length) {
      try {
        const st1 = store.loadState()
        const nextMap = { ...(st1.agentFailAlertAt && typeof st1.agentFailAlertAt === 'object' ? st1.agentFailAlertAt : {}) }
        // 候选 id（a.id）会成为事件的 dedupeKey（ingest 里 ev.id 是 hashId('ev', `${key}:${trigger.id}`)），按 dedupeKey 匹配而不是 ev.id。
        const addedByKey = new Map(added.map((e) => [e.dedupeKey, e]))
        const existingByKey = new Map(store.loadEvents().map((e) => [e.dedupeKey, e]))
        let dirty = false
        for (const a of failureClusters) {
          const isAdded = addedByKey.has(a.id)
          const existing = existingByKey.get(a.id)
          // 冷却只在告警确实投递成功、或已存在且已投递过时才记；入箱/投递失败不浪费冷却（下轮会重试，ingest 去重防重复事件）。
          const deliveredOk = isAdded ? (defer ? deliveryOk : true) : existing?.delivered === true
          if (deliveredOk) { nextMap[a.meta.agent] = now; dirty = true }
          if (isAdded) store.appendAudit({ type: 'agent_failure_alert', agent: a.meta.agent, count: a.meta?.count || 0, sessionIds: (a.meta?.sessionIds || []).slice(0, 10) })
        }
        if (dirty) { st1.agentFailAlertAt = nextMap; store.saveState(st1) }
      } catch (e) { try { store.appendAudit({ type: 'agent_failure_alert_state_error', error: String(e?.message || e).slice(0, 120) }) } catch { /* ignore */ } }
    }
    if (watchAlerts.length) {
      try {
        // 只有提醒事件确实入箱（或已存在待重试投递）后才给任务标 watchTimeoutNotifiedAt；入箱失败不提前标记，避免提醒丢失。
        const addedByKey = new Map(added.map((e) => [e.dedupeKey, e]))
        const existingByKey = new Map(store.loadEvents().map((e) => [e.dedupeKey, e]))
        const tks = store.loadTasks(); let dirty = false
        for (const a of watchAlerts) {
          const isAdded = addedByKey.has(a.id); const exists = existingByKey.has(a.id)
          if (!isAdded && !exists) continue
          const i = tks.findIndex((t) => t.id === a.taskId)
          if (i >= 0 && !tks[i].watchTimeoutNotifiedAt) { tks[i] = { ...tks[i], watchTimeoutNotifiedAt: now }; dirty = true }
          if (isAdded) store.appendAudit({ type: 'watch_timeout_reminder', taskId: a.taskId, watchId: a.watchId, ageHours: a.meta?.ageHours })
        }
        if (dirty) store.saveTasks(tks)
      } catch (e) { try { store.appendAudit({ type: 'watch_timeout_reminder_error', error: String(e?.message || e).slice(0, 120) }) } catch { /* ignore */ } }
    }
    if (!summary) summary = `发现 ${added.length} 条`
    return { summary }
  }

  // 白天增量进展核对（E6 子项 progress）：与维持/洞察/盘点/换会话互斥，避免并发写台账与看板。
  async function runProgressSyncNow(now, manual = false) {
    const settings = store.loadSettings()
    if (stopped || !settings.enabled || onboardingStageOf(settings) !== 'ready') return { ok: false, skipped: 'not-ready', summary: '不在工作阶段' }
    if (maintenancePromise || insightJobActive) return { ok: true, skipped: 'busy', summary: '维护/了解你进行中，稍后核对' }
    const st = store.loadState()
    if (inspectNightlyReconcile(st, now).phase !== 'none') return { ok: true, skipped: 'reconcile', summary: '盘点/冻结中，稍后核对' }
    if (getOwnerRotation(st)?.status === 'requested' || getOwnerActivation(st)?.phase) return { ok: true, skipped: 'rollover', summary: '换会话进行中，稍后核对' }
    try { return await runProgressSync({ store, llm, now, manual, audit: (e) => store.appendAudit(e) }) }
    catch (e) {
      try { store.appendAudit({ type: 'progress_sync_error', stage: 'run', error: String(e?.message || e).slice(0, 160) }) } catch { /* ignore */ }
      return { ok: false, skipped: 'error', summary: '进展核对出错' }
    }
  }

  // 所有关联会话已归档的任务统一收尾（不调 LLM）；失败只记审计，不阻塞巡检/手动触发。
  async function reconcileArchivedTasksNow(now = Date.now()) {
    try {
      const stats = reconcileArchivedSessionTasks(store, await readArchivedSessionKeys(), now)
      if (stats.changed || stats.closed || stats.markedDone || stats.pinnedPending) {
        store.appendAudit({ type: 'archived_sessions_reconciled', closed: stats.closed, markedDone: stats.markedDone, pinnedPending: stats.pinnedPending, changed: stats.changed, cancelledWork: stats.cancelledWork })
      }
      return stats
    } catch (e) {
      store.appendAudit({ type: 'archived_sessions_reconcile_error', error: String(e?.message || e).slice(0, 160) })
      return { changed: 0, closed: 0, markedDone: 0, pinnedPending: 0, cancelledWork: 0, error: String(e?.message || e) }
    }
  }

  // 近实时实况同步：不调 LLM、不受摘要冷却影响；每 60 秒最多一次，把关联会话的最新用户/助手事实尽快写入任务。
  let liveEvidenceBusy = false
  let lastLiveEvidenceAt = 0
  async function runLiveEvidenceNow(now = Date.now()) {
    if (stopped || liveEvidenceBusy || now - lastLiveEvidenceAt < LIVE_EVIDENCE_INTERVAL_MS) return
    const settings = store.loadSettings()
    if (!settings.enabled || onboardingStageOf(settings) !== 'ready') return
    if (maintenancePromise || insightJobActive) return
    const st = store.loadState()
    if (inspectNightlyReconcile(st, now).phase !== 'none') return
    if (getOwnerRotation(st)?.status === 'requested' || getOwnerActivation(st)?.phase) return
    lastLiveEvidenceAt = now
    liveEvidenceBusy = true
    try { await runLiveEvidenceSync({ store, settings, now, audit: (e) => store.appendAudit(e) }) }
    catch (e) { try { store.appendAudit({ type: 'live_evidence_error', stage: 'run', error: String(e?.message || e).slice(0, 160) }) } catch { /* ignore */ } }
    finally { liveEvidenceBusy = false }
  }

  // 运行时工作单也只唤醒有效策略 auto 的任务；manual/observe/待核实任务的到期工单不自动催办（保留在 runtime 中，改回 auto 后继续）。
  function dueRuntimeWork(at, stg) {
    const tasks = store.loadTasks(); const byId = new Map(tasks.map((t) => [t.id, t]))
    return workItemsDue(store, at).filter((wi) => {
      const t = wi.taskId ? byId.get(wi.taskId) : null
      // 空 taskId/找不到任务/归档/已完成/status 被锁定的任务不放行；只有有效 auto 且非歧义的任务才到期提醒。
      if (!t || t.archived || t.status === 'done' || t.syncConflict?.ambiguous || isTaskClosedByArchivedSession(t)) return false
      if (taskAdvancePolicy(t, stg) !== 'auto') return false
      return !(Array.isArray(t.pinnedFields) && t.pinnedFields.includes('status'))
    })
  }

  function dueForTrigger(trigger, settings, state, now) {
    const last = Number(state.triggerLastRun?.[trigger.id]) || 0
    const sch = trigger.schedule
    if (trigger.kind === 'schedule') {
      if (!sch) return false
      if (sch.type === 'interval') return now - last >= sch.minutes * 60000
      if (sch.type === 'daily') {
        const [h, m] = String(sch.time || '09:00').split(':').map(Number)
        const t = new Date(now)
        const target = new Date(t.getFullYear(), t.getMonth(), t.getDate(), h, m, 0, 0).getTime()
        return now >= target && last < target
      }
      return false
    }
    const defaultPoll = { mail: 5, rss: 30, session: 1440, task: 5, social: 30, hn: 30, watch: 30 }
    const minutes = sch?.type === 'interval' ? sch.minutes : (defaultPoll[trigger.kind] || 30)
    return now - last >= minutes * 60000
  }

  // E9 任务看板巡检：到期（due）提醒 + 卡住（stallDays 天没变化）提醒 → 投递会话 + toast
  // 送达成功才记「已提醒」（失败下轮重试）；送达后重新读任务写标记，避免覆盖并发修改
  async function runTaskBoardWatch(trigger, settings, now = Date.now()) {
    const stallDays = Number(settings.tasks?.stallDays) || 3
    const day = localDateString(new Date(now))
    const tasks = store.loadTasks().filter((x) => !x.archived && !isTaskClosedByArchivedSession(x))
    const ledgerNow = store.loadLedger()
    const insightByItem = new Map((ledgerNow.items || []).map((x) => [x.id, x]))
    const hits = []
    for (const tk of tasks) {
      if (!tk || tk.source === 'watch-check' || tk.status === 'done' || tk.status === 'paused') continue // 轻量关注查看不做到期/卡住提醒
      // E9 普通到期/停滞提醒只面向有效 auto、非歧义的 todo/doing；manual/observe 不自动打扰，waiting/review 交给早晚汇总。
      if (!['todo', 'doing'].includes(tk.status)) continue
      if (taskAdvancePolicy(tk, settings) !== 'auto' || tk.syncConflict?.ambiguous) continue
      if (tk.due) {
        const due = String(tk.due).trim().slice(0, 10)
        if (/^\d{4}-\d{2}-\d{2}$/.test(due) && due <= day && tk.dueRemindedDate !== day) hits.push({ t: tk, kind: 'due', due })
      }
      const it0 = tk.insightId ? insightByItem.get(tk.insightId) : null
      // 真实会话活动时间优先（任务绑定的原会话 → 工作项绑定会话/旧分组 → 任务时间），避免洞察停摆或手工任务无 insightId 时误报停滞
      const last = Math.max(latestTaskActivity(tk, it0, ledgerNow, tk.updatedAt || tk.createdAt || 0), taskRealLastActivity(tk, ledgerNow), Number(tk.updatedAt) || 0, Number(tk.createdAt) || 0)
      if (last && now - last > stallDays * 86400000) {
        const lr = Number(tk.stallRemindedAt || 0)
        if (!lr || now - lr > stallDays * 86400000) hits.push({ t: tk, kind: 'stall', stale: Math.max(1, Math.floor((now - last) / 86400000)) })
      }
    }
    if (!hits.length) return '任务看板巡检：无到期/卡住'
    const lines = hits.map((h) => h.kind === 'due' ? `⏰ 到期（${h.due}）：${h.t.title}` : `⏳ 卡住 ${h.stale} 天：${h.t.title}${h.t.nextStep ? '（下一步：' + h.t.nextStep + '）' : ''}`)
    const sid = trigger.params?.sessionId || settings.channels.sessionId
    let delivered = false
    if (sid) {
      const snap = {}
      const text = `[大总管 · 任务看板巡检] 有 ${hits.length} 条任务要提醒老板：\n${lines.join('\n')}\n\n${reportSuffix(now, snap, isGuidanceTarget(sid))}\n\n请用「大总管」的口吻、大白话向老板汇报并建议下一步（按上面的汇报规范）。`
      try { await deliverToSession(sid, text); delivered = true; commitTaskBoardReport(snap) } catch (e) { store.appendAudit({ type: 'deliver_error', triggerId: trigger.id, error: String(e?.message || e).slice(0, 160) }) }
    } else store.appendAudit({ type: 'task_board_reminder_skip', reason: 'no sessionId', count: hits.length })
    let toastOk = false
    if (settings.channels?.windowsToast !== false && (delivered || !sid)) {
      try {
        const tr = await notifyWindows(`大总管 · 任务 · ${hits.length} 条到期/卡住`, lines.join('；').slice(0, 180))
        toastOk = !!tr?.ok
        store.appendAudit({ type: 'toast', label: '任务看板巡检', count: hits.length, ok: toastOk })
      } catch (e) { store.appendAudit({ type: 'toast_error', error: String(e?.message || e).slice(0, 120) }) }
    }
    if (!delivered && !(toastOk && !sid)) return `任务看板巡检：提醒 ${hits.length} 条未送达（下轮重试）`
    const fresh = store.loadTasks()
    const byId = new Map(fresh.map((x) => [x.id, x]))
    for (const h of hits) {
      const cur = byId.get(h.t.id)
      if (!cur) continue
      if (h.kind === 'due') cur.dueRemindedDate = day
      else cur.stallRemindedAt = now
    }
    store.saveTasks(fresh)
    store.appendAudit({ type: 'task_board_reminder', count: hits.length, kinds: hits.map((h) => h.kind).join(',') })
    return `任务看板巡检：提醒 ${hits.length} 条（到期 ${hits.filter((h) => h.kind === 'due').length}、卡住 ${hits.filter((h) => h.kind === 'stall').length}）`
  }

  async function runTrigger(trigger, opts = {}) {
    const settings = store.loadSettings()
    const now = opts.now || Date.now()
    await reconcileArchivedTasksNow(now)
    store.appendAudit({ type: 'trigger_start', triggerId: trigger.id, kind: trigger.kind, manual: !!opts.manual })
    let summary = ''
    try {
      if (trigger.kind === 'task' && trigger.params?.watch === 'all') {
        const checks = trigger.params?.checks && typeof trigger.params.checks === 'object' ? trigger.params.checks : { pending: true, jobs: true, board: true, progress: true, discovery: true }
        const parts = []
        const subIds = []
        // 会话发现先于/独立于 LLM 进展同步：即使模型摘要失败或冷却，也能拿到今日新会话/变更清单并通知大总管。
        if (checks.discovery !== false) {
          try {
            const dr = await runSessionDiscoveryNow(now)
            parts.push('会话发现 ' + (dr.summary || (dr.ok ? '完成' : '失败'))); subIds.push('E6')
          } catch (e) {
            const error = String(e?.message || e).slice(0, 140)
            try { store.appendAudit({ type: 'session_discovery_error', error }) } catch { /* ignore */ }
            parts.push('会话发现 失败：' + error); subIds.push('E6')
          }
        }
        if (checks.pending !== false) { const r = await runSingleTaskWatch('pending', trigger, settings, now, !!opts.manual); parts.push('会话/等确认 ' + r.summary); subIds.push('E6') }
        if (checks.jobs !== false) { const r = await runSingleTaskWatch('jobs', trigger, settings, now, !!opts.manual); parts.push('任务结果 ' + r.summary); subIds.push('E7') }
        if (checks.board !== false) { const r = await runSingleTaskWatch('board', trigger, settings, now, !!opts.manual); parts.push('看板 ' + r.summary); subIds.push('E9') }
        if (checks.progress !== false) { const r = await runProgressSyncNow(now, !!opts.manual); parts.push('进展同步 ' + (r?.summary || '完成')); subIds.push('E6') }
        try {
          const reminderSummary = formatMeshReminderSummary(await readMeshReminders())
          if (reminderSummary) parts.push(reminderSummary)
        } catch (e) { parts.push('助手定时提醒读取不可用（' + String(e?.message || e).slice(0, 80) + '）') }
        try {
          const wr = reconcileWatchSchedules({ store, now, apply: true })
          if (!wr.ok) parts.push('关注对账：DSH 日程读不到（无法确认是否重复）')
          else if (wr.duplicates.length || wr.autoDisabled.length || wr.reverse.length) parts.push(`关注对账：重复 ${wr.duplicates.length}${wr.autoDisabled.length ? `，自动同步停 ${wr.autoDisabled.length}` : ''}${wr.reverse.length ? `，反向提醒 ${wr.reverse.length}` : ''}`)
        } catch (e) { try { store.appendAudit({ type: 'watch_schedule_error', error: String(e?.message || e).slice(0, 140) }) } catch { /* ignore */ } }
        if (!parts.length) summary = '任务与会话巡检：全部子项已停用'
        else {
          summary = '任务与会话巡检：' + parts.join('；')
          try { const stp = store.loadState(); stp.triggerLastRun = { ...(stp.triggerLastRun || {}), [trigger.id]: Date.now(), ...Object.fromEntries(subIds.map((id) => [id, Date.now()])) }; store.saveState(stp) } catch { /* ignore */ }
        }
      } else if (trigger.kind === 'task') {
        const r = await runSingleTaskWatch(trigger.params?.watch === 'board' ? 'board' : trigger.params?.watch === 'pending' ? 'pending' : 'jobs', trigger, settings, now, !!opts.manual)
        summary = trigger.params?.watch === 'board' ? r.summary : '任务巡检：' + r.summary
      } else if (trigger.kind === 'schedule') {
        // v3：定时「唤醒」大总管会话（心跳 / 晨巡）——由 agent 自己判断这一轮做什么；
        // 插件不再自己抓取邮件/新闻/社交（那些是 agent 的能力）。
        // 省 token：自动心跳先做确定性硬门控；无硬待办时由小上下文巡检工人决定是否值得唤醒主会话，
        // 仍保留每小时主动巡检能力；手动/换会话首次巡检/运行时紧急唤醒继续走完整提示（不缩能力）。
        const sid = opts.sessionIdOverride || trigger.params?.sessionId || settings.channels.sessionId
        if (!sid) { summary = '未配置大总管会话，跳过巡查' } else {
          const prompt = trigger.params?.prompt ? `\n${trigger.params.prompt}` : ''
          // 自动巡检/运行时紧急唤醒只把有效 auto 且非歧义任务带进复查块（manual/observe 不自动催办、不自动复查）；老板手动触发保留全量。
          const allReviewTasks = store.loadTasks().filter((t) => t && !t.archived && !isTaskClosedByArchivedSession(t))
          const reviewTasks = opts.manual ? allReviewTasks : allReviewTasks.filter((t) => t && taskAdvancePolicy(t, settings) === 'auto' && !t.syncConflict?.ambiguous)
          const missingReviews = pendingMissingReviews(reviewTasks, store.loadLedger(), store.loadDossiers(), store.loadState().reconcileMissing || {})
          const review = buildResumeReviewBlock(reviewTasks, now, missingReviews)
          // 单次最多带 8 张，防大量阻塞单把 prompt 撑爆；余下仍到期，下个 tick urgent 会接着叫醒。
          const runtimeWork = dueRuntimeWork(now, settings).slice(0, 8)
          const runtimeBlock = buildRuntimeWorkBlock(runtimeWork)
          const text = `[大总管 · 主动巡检] 到了「${trigger.name}」时间（${new Date(now).toLocaleString('zh-CN')}）。\n` +
            `请自己判断这一轮要不要做点主动的事：看任务看板有没有到期/卡住、想一想老板最近在忙什么、关心什么，该提醒就在这个会话里跟老板说。\n` +
            `需要用到外部信息（邮件、网站、搜索、其它 agent）时，用你自己的工具，或派给合适的 agent（dazongguan_dispatch：可新建会话，也可指定 session 让它续接之前的对话）。\n` +
            `【本轮先做】必须先处理文末【任务运行时工作单】（每张都要办并回执，不得跳过）；没有工作单时，按【暂停任务复查】逐个实测没有结构化探针的暂停任务：满足就恢复在跑并回原 agent 原会话续跑，不满足写清还缺什么；只汇总等老板拍板/待排期项，不要代选。有工作单、暂停/等待/待排期或在跑项时，不得跳过检查直接回「本轮无事」；确实没有任何要交代的事项时才可简短回「本轮无事」。有要向老板说的，按下面的汇报规范用大白话输出。${prompt}`
          // 到点关注 → 生成轻量查看任务；「值得做」建议发现即由后台 flush 立即通知，不再绑在心跳末尾
          let queuedWatches = []
          try {
            queuedWatches = proactive.queueDueWatches(now)
          } catch (e) { store.appendAudit({ type: 'proactive_queue_error', error: String(e?.message || e).slice(0, 160) }) }
          const watchBlock = queuedWatches.length ? `\n\n${proactive.watchQueuePrompt(queuedWatches)}` : ''
          // 固定的真实输入：执行健康 + 今日新会话/变更会话 + 关注↔DSH 日程对账（都来自插件只读实测，不靠模型猜）。
          let healthBlock = '', discoveryBlock = '', discoveryData = null, schedBlock = ''
          try {
            const h = execHealthNow(now)
            healthBlock = '\n\n' + buildExecHealthBlock(h)
            try { store.appendAudit({ type: 'exec_health', window: '72h', available: h.available, total: h.turns?.total || 0, completed: h.turns?.completed || 0, failed: h.turns?.failed || 0, today: h.todayTurns || null, logError: h.logError || undefined }) } catch { /* ignore */ }
          } catch (e) { healthBlock = '\n\n' + buildExecHealthBlock({ available: false, logError: String(e?.message || e).slice(0, 120) }) }
          try {
            discoveryData = await discoverSessionChanges({ store, settings, now })
            discoveryBlock = '\n\n' + buildSessionDiscoveryBlock(discoveryData)
          } catch (e) {
            const error = String(e?.message || e).slice(0, 140)
            discoveryData = { ok: false, error }
            try { store.appendAudit({ type: 'session_discovery_error', error, stage: 'heartbeat' }) } catch { /* ignore */ }
            discoveryBlock = '\n\n' + buildSessionDiscoveryBlock({ ok: false, error })
          }
          try {
            const wr = reconcileWatchSchedules({ store, now, apply: false })
            schedBlock = '\n\n' + buildWatchScheduleBlock(wr)
          } catch (e) { schedBlock = '\n\n' + buildWatchScheduleBlock({ scheduleBlind: true, scheduleError: String(e?.message || e).slice(0, 120) }) }
          const reportSnap = {}
          // 停滞提醒：doing 超 6 小时无新会话的任务（老板 2026-12-24 确认阈值 6h；每 6h 最多提醒一次）
          let stallText = ''
          try {
            const stt = store.loadState()
            if (now - (Number(stt.stallRemindedAt) || 0) > 6 * 3600000) {
              const ts = store.loadTasks(); const lg2 = store.loadLedger(); const im = new Map((lg2.items || []).map((x) => [x.id, x]))
              const stalled = ts.filter((x) => !x.archived && !isTaskClosedByArchivedSession(x) && x.status === 'doing' && x.source !== 'dispatch' && x.source !== 'watch-check' && taskAdvancePolicy(x, settings) === 'auto' && !x.syncConflict?.ambiguous).map((x) => { const it = x.insightId ? im.get(x.insightId) : null; const last = Math.max(latestTaskActivity(x, it, lg2, x.updatedAt || x.createdAt || 0), Number(x.liveAt) || 0); return { t: x, h: last ? (now - last) / 3600000 : 0 } }).filter((x) => x.h >= 6)
              if (stalled.length) {
                stallText = '\n\n⏳ 停滞提醒（老板要求：doing 超 6 小时无新会话必须核实）：' + stalled.map((x) => '\n- ' + x.t.title + '（' + Math.floor(x.h) + ' 小时无新进展；当前下一步：' + String(x.t.nextStep || '').slice(0, 60) + '）').join('') + '\n请逐条核实：能推进的必须回原负责 agent 的原会话续接（先 dazongguan_dispatch action=agents 看「任务归口」拿原会话 id，再 send 带 session；不得改派别的 agent；原会话过长才在原 agent 新建会话并附任务总结/目录/已有文档）；条件未达/等外部结果的用 dazongguan_task update 改 status=paused 并写 resumeWhen（恢复条件）；不值得做的改 done。并在本轮报表里向老板说明处置。'
              }
            }
          } catch { /* ignore */ }
          // 智能心跳只在自动 tick 生效；手动触发、换会话首次巡检、运行时紧急唤醒与 LLM 关闭时保留完整旧行为。
          const smartHeartbeat = !opts.manual && !opts.rolloverCheck && !opts.runtimeUrgent && !opts.sessionIdOverride &&
            settings.heartbeat?.smart !== false && settings.llm?.enabled !== false && typeof llm?.complete === 'function' && trigger.params?.legacy !== true
          let smartHandled = false
          let pausedDue = []
          if (smartHeartbeat) {
            const hardReasons = []
            // 不是所有暂停都要每小时叫醒主会话：等用户本人动作的暂停不自动复查；其余外部条件类按 6 小时复查周期唤醒。
            pausedDue = (review.manualPausedTasks || []).filter((t) => !isUserGatedPause(t) && taskAdvancePolicy(t, settings) === 'auto' && !t.syncConflict?.ambiguous && (!Number(t.resumeCheckedAt) || now - Number(t.resumeCheckedAt) >= PAUSED_RECHECK_MS))
            if (pausedDue.length > 0) hardReasons.push(`manual_paused:${pausedDue.length}`)
            const flaggedAuto = reviewTasks.filter((t) => t && !t.archived && t.reviewNeeded && taskAdvancePolicy(t, settings) === 'auto' && !t.syncConflict?.ambiguous).length
            if (flaggedAuto > 0) hardReasons.push(`review_flagged:${flaggedAuto}`)
            if (review.missingReviewFlagged > 0) hardReasons.push(`missing_review:${review.missingReviewFlagged}`)
            if (runtimeWork.length) hardReasons.push(`runtime_work:${runtimeWork.length}`)
            if (queuedWatches.length) hardReasons.push(`watch_queue:${queuedWatches.length}`)
            if (stallText) hardReasons.push('stalled_tasks')
            if (discoveryData && discoveryData.ok === false) hardReasons.push('discovery_failed')
            if (Array.isArray(discoveryData?.unlinked) && discoveryData.unlinked.length) hardReasons.push(`unlinked_sessions:${discoveryData.unlinked.length}`)
            if (hardReasons.length === 0) {
              smartHandled = true
              const hb = store.loadState().heartbeat && typeof store.loadState().heartbeat === 'object' ? store.loadState().heartbeat : {}
              const brief = buildPatrolBrief({
                tasks: store.loadTasks(), watches: store.loadWatches().items || [], habits: (store.loadHabits().habits || []).filter((h) => h.status !== 'retired'),
                ledger: store.loadLedger(), healthBlock, discovery: discoveryData, lastNotice: hb.lastNotice || null, settings, now,
              })
              const briefHash = heartbeatBriefHash(brief)
              let skipWorker = ''
              if (hb.lastWorkerBriefHash === briefHash && hb.lastWorkerNotify === false) skipWorker = 'unchanged_silent'
              else if (hb.lastWorkerBriefHash === briefHash && hb.lastWorkerNotify === true && Number(hb.lastNoticeAt || 0) && now - Number(hb.lastNoticeAt) < HEARTBEAT_NOTIFY_COOLDOWN_MS) skipWorker = 'recent_notice_cooldown'
              if (skipWorker) {
                try {
                  const st0 = store.loadState(); st0.heartbeat = { ...(st0.heartbeat || {}), lastSkipAt: now, lastSkipReason: skipWorker }; store.saveState(st0)
                  store.appendAudit({ type: 'heartbeat_silent', triggerId: trigger.id, reason: skipWorker, briefHash })
                } catch { /* ignore */ }
                summary = '心跳巡检：静默（状态未变，无需打扰）'
              } else {
                let decision = null
                try {
                  const workerPrompt = buildPatrolWorkerPrompt({ triggerName: trigger.name, brief, now })
                  const caps = [HEARTBEAT_WORKER_MAX_TOKENS, HEARTBEAT_WORKER_RETRY_MAX_TOKENS]
                  const attempts = []
                  let r = null
                  let raw = ''
                  for (let i = 0; i < caps.length; i++) {
                    r = await llm.complete(workerPrompt, { system: '你是严谨的中文主动巡检判断器，只输出 JSON。', maxTokens: caps[i], timeoutMs: HEARTBEAT_WORKER_TIMEOUT_MS, reasoningEffort: 'lowest' })
                    raw = String(r?.text || '')
                    decision = parsePatrolDecision(raw)
                    attempts.push({ maxTokens: caps[i], tokens: Number(r?.tokens) || 0, finishKind: r?.finishKind || '', parseMode: decision.parseMode || 'json', rawLen: raw.length, reasoningEffort: r?.reasoningEffort || '' })
                    const retryable = r?.finishKind === 'max-tokens' && (!raw.trim() || decision.fallback)
                    if (!retryable || i === caps.length - 1) break
                    // 思考型模型的输出上限被思考耗尽：只做一次更高上限重试，避免无限/循环烧 token。
                    store.appendAudit({ type: 'heartbeat_worker_retry', triggerId: trigger.id, attempt: i + 1, finishKind: r?.finishKind || '', tokens: Number(r?.tokens) || 0, nextMaxTokens: caps[i + 1], reasoningEffort: r?.reasoningEffort || '' })
                  }
                  const rawHead = raw.slice(0, 260)
                  const rawTail = raw.length > 260 ? raw.slice(-260) : ''
                  const totalTokens = attempts.reduce((sum, a) => sum + (Number(a.tokens) || 0), 0)
                  store.appendAudit({
                    type: 'heartbeat_worker', triggerId: trigger.id, notify: !!decision.notify, fallback: !!decision.fallback, tokens: totalTokens,
                    title: decision.title || '', reason: decision.reason || '', parseMode: decision.parseMode || 'json',
                    finishKind: r?.finishKind || '', usage: r?.usage || null, rawLen: raw.length, rawHead, ...(rawTail ? { rawTail } : {}),
                    reasoningEffort: r?.reasoningEffort || '', attempts,
                  })
                } catch (e) {
                  decision = parsePatrolDecision('')
                  decision.parseMode = 'error'
                  store.appendAudit({ type: 'heartbeat_worker_error', triggerId: trigger.id, error: String(e?.message || e).slice(0, 160) })
                }
                // 等待老板拍板/验收的任务只在早晚汇总窗口允许汇总提醒；其它时段即使工人返回提醒也确定性静默。
                // 判定不依赖 fallback/reasonType 是否规范：只要最终提醒指向 waiting/review 或 reasonType=waiting_digest，就归入全局 waiting_digest 冷却。
                let waitingNudge = false
                if (decision.notify) {
                  const waitingRef = decision.taskId ? store.loadTasks().find((t) => t.id === decision.taskId) : null
                  waitingNudge = decision.reasonType === 'waiting_digest' || !!(waitingRef && ['waiting', 'review'].includes(waitingRef.status))
                  if (waitingNudge && !isWaitingDigestWindow(now)) {
                    store.appendAudit({ type: 'heartbeat_notice_skipped', triggerId: trigger.id, reason: 'waiting_outside_digest_window', taskId: decision.taskId || '', reasonType: decision.reasonType || '' })
                    decision = { ...decision, notify: false, reason: '等待老板拍板/验收不在早晚汇总时段，暂不提醒' }
                  }
                }
                if (!decision.notify) {
                  const st0 = store.loadState(); st0.heartbeat = { ...(st0.heartbeat || {}), lastWorkerAt: now, lastWorkerBriefHash: briefHash, lastWorkerNotify: false, lastSilentAt: now, lastSilentReason: decision.reason || '无具体事项' }; store.saveState(st0)
                  store.appendAudit({ type: 'heartbeat_silent', triggerId: trigger.id, reason: 'worker_no_action', briefHash, workerReason: decision.reason || '' })
                  summary = '心跳巡检：静默（无待办；自由巡检未发现需提醒的事项）'
                } else {
                  const noticeHash = heartbeatNoticeHash(decision)
                  const alertTaskId = decision.taskId || ''
                  const alertReasonType = waitingNudge ? 'waiting_digest' : (decision.reasonType || '')
                  const cooldownTask = alertTaskId && alertReasonType ? store.loadTasks().find((t) => t.id === alertTaskId) || null : null
                  // 早晚汇总按全局 8 小时冷却（每个汇总窗口最多一次）；普通任务按 taskId+原因+证据时间冷却。
                  const alertKey = waitingNudge ? 'waiting_digest' : (cooldownTask ? `${alertTaskId}|${alertReasonType}` : '')
                  const alertEvidenceAt = waitingNudge ? 0 : (cooldownTask ? taskRealLastActivity(cooldownTask, store.loadLedger()) : 0)
                  const oldCooldowns = hb.noticeCooldowns && typeof hb.noticeCooldowns === 'object' ? hb.noticeCooldowns : {}
                  let duplicateByTask = false
                  if (!decision.fallback && alertKey) {
                    const ent = oldCooldowns[alertKey]
                    if (ent && Number(ent.at) && now - Number(ent.at) < heartbeatReasonCooldownMs(alertReasonType) && alertEvidenceAt <= Number(ent.evidenceAt || 0)) duplicateByTask = true
                  }
                  // fallback 兜底同样受冷却约束：同失败反复兜底 4 小时内不再唤醒；waiting 汇总的 8 小时由上方全局 key 负责。
                  const duplicateByHash = hb.lastNoticeHash === noticeHash && Number(hb.lastNoticeAt || 0) && now - Number(hb.lastNoticeAt) < HEARTBEAT_NOTIFY_COOLDOWN_MS
                  if (duplicateByTask || duplicateByHash) {
                    // 同一任务+原因在冷却内且证据未前进：换标题/文案也不重复叫醒；有新证据则立即解除。
                    const st0 = store.loadState(); st0.heartbeat = { ...(st0.heartbeat || {}), lastWorkerAt: now, lastWorkerBriefHash: briefHash, lastWorkerNotify: true, lastDuplicateSuppressedAt: now }; store.saveState(st0)
                    store.appendAudit({ type: 'heartbeat_notice_suppressed', triggerId: trigger.id, reason: duplicateByTask ? 'task_reason_cooldown' : 'duplicate_within_cooldown', noticeHash, taskId: alertTaskId, reasonType: alertReasonType, alertKey })
                    summary = '心跳巡检：静默（同一提醒冷却中）'
                  } else {
                    const alert = `[大总管 · 主动巡检] 到了「${trigger.name}」时间（${new Date(now).toLocaleString('zh-CN')}）。\n` +
                      `轻量巡检发现值得跟进：**${decision.title}**\n${decision.message}${decision.nextStep ? `\n建议下一步：${decision.nextStep}` : ''}\n\n` +
                      `请先用工具核实（任务、会话、关注项等），能推进的主动推进/派活并回执；需要用户知道再按常驻汇报规范用大白话简短告知；若核实无事后简短回「本轮无事」。不要只凭这条提示编造或瞎派活。`
                    try {
                      await deliverToSession(sid, alert)
                      const st0 = store.loadState()
                      st0.heartbeat = { ...(st0.heartbeat || {}), lastWorkerAt: now, lastWorkerBriefHash: briefHash, lastWorkerNotify: true, lastNoticeAt: now, lastNoticeHash: noticeHash, lastNotice: { at: now, title: decision.title, message: decision.message, nextStep: decision.nextStep } }
                      const nextCooldowns = { ...oldCooldowns }
                      for (const [k, v] of Object.entries(nextCooldowns)) { if (!v || !Number(v.at) || now - Number(v.at) > 7 * 86400000) delete nextCooldowns[k] }
                      if (alertKey) nextCooldowns[alertKey] = { at: now, evidenceAt: alertEvidenceAt, title: decision.title || '', reasonType: alertReasonType }
                      st0.heartbeat.noticeCooldowns = nextCooldowns
                      store.saveState(st0)
                      store.appendAudit({ type: 'heartbeat_notice_sent', triggerId: trigger.id, title: decision.title, noticeHash, fallback: !!decision.fallback, taskId: alertTaskId, reasonType: alertReasonType })
                      summary = `已唤醒大总管（${trigger.name}：轻量巡检提示）`
                    } catch (e) { summary = `唤醒失败：${String(e?.message || e).slice(0, 120)}` }
                  }
                }
              }
            } else {
              store.appendAudit({ type: 'heartbeat_hard_wake', triggerId: trigger.id, reasons: hardReasons })
            }
          }
          if (!smartHandled) {
            // 硬待办唤醒用紧凑格式；手动触发/换会话首次巡检等继续完整格式，确保必做清单与规则不丢。
            const compact = smartHeartbeat && !!opts && !opts.manual && !opts.rolloverCheck && !opts.runtimeUrgent && !opts.sessionIdOverride
            const discoveryUse = compact ? (discoveryData ? buildSessionDiscoveryBlock(discoveryData, { compact: true, maxItems: 12 }) : discoveryBlock) : discoveryBlock
            const reviewTasksCompact = compact ? reviewTasks.filter((t) => !(t && t.status === 'paused' && (review.manualPausedTasks || []).some((m) => m.id === t.id) && !pausedDue.some((m) => m.id === t.id))) : reviewTasks
            const reviewUse = compact ? buildResumeReviewBlock(reviewTasksCompact, now, missingReviews, { compact: true }) : review
            const fullText = text + healthBlock + '\n\n' + discoveryUse + schedBlock + watchBlock + `\n\n${reportSuffix(now, reportSnap, isGuidanceTarget(sid), { compact })}`
            let delivered = false
            try {
              await deliverToSession(sid, fullText + stallText + '\n\n' + reviewUse.text + (runtimeBlock ? '\n\n' + runtimeBlock : ''))
              delivered = true
            } catch (e) {
              // 未送达：撤销本轮排队/提议标记，下一轮还能再试
              try { if (queuedWatches.length) proactive.rollbackQueuedWatches(queuedWatches) } catch { /* ignore */ }
              summary = `唤醒失败：${String(e?.message || e).slice(0, 120)}`
            }
            if (delivered) {
              // 已送达后的记账/消变化是独立副作用：这里失败不能误报“唤醒失败”并撤销已发出的关注队列。
              try { commitTaskBoardReport(reportSnap) } catch (e) { store.appendAudit({ type: 'post_delivery_error', stage: 'commit_board_report', triggerId: trigger.id, error: String(e?.message || e).slice(0, 160) }) }
              if (stallText) { try { const stMark = store.loadState(); stMark.stallRemindedAt = now; store.saveState(stMark) } catch (e) { store.appendAudit({ type: 'post_delivery_error', stage: 'stall_mark', triggerId: trigger.id, error: String(e?.message || e).slice(0, 160) }) } } // 送达后才记，失败下次 E2 还能补提醒
              store.appendAudit({ type: 'resume_review_dispatched', at: now, paused: reviewUse.paused, waiting: reviewUse.waiting, todo: reviewUse.todo, pausedIds: reviewUse.pausedIds, waitingIds: reviewUse.waitingIds, todoIds: reviewUse.todoIds })
              if (runtimeWork.length) {
                try {
                  const marked = markWorkDispatched(store, runtimeWork.map((x) => x.id), now)
                  store.appendAudit({ type: 'runtime_work_dispatched', count: marked, ids: runtimeWork.map((x) => x.id) })
                } catch (e) { store.appendAudit({ type: 'post_delivery_error', stage: 'mark_runtime_work', triggerId: trigger.id, error: String(e?.message || e).slice(0, 160) }) }
              }
              summary = `已唤醒大总管（${trigger.name}）`
            }
          }
        }      } else if (trigger.kind === 'session') {
        const { errors, note } = await collectCandidates('session', settings, { llmInsight: true })
        summary = note ? `${trigger.name}：${note}` : `${trigger.name}：无更新${Object.keys(errors).length ? `；错误：${Object.keys(errors).join(',')}` : ''}`
      } else {
        summary = `未知触发类型：${trigger.kind}`
      }
    } catch (e) {
      summary = `出错：${String(e?.message || e).slice(0, 160)}`
      store.appendAudit({ type: 'trigger_error', triggerId: trigger.id, error: String(e?.message || e) })
    }
    const st = store.loadState()
    st.triggerLastRun = { ...(st.triggerLastRun || {}), [trigger.id]: Date.now() }
    // 「上次运行」用于展示真正发生的事：无发现的任务扫描（每 5 分钟）不覆盖它
    const quietTaskScan = trigger.kind === 'task' && (/发现 0 条$/.test(summary) || /无到期\/卡住$/.test(summary) || /未送达/.test(summary) || /投递失败/.test(summary))
    if (!quietTaskScan) { st.lastRunAt = Date.now(); st.lastRunSummary = summary }
    store.saveState(st)
    store.appendAudit({ type: 'trigger_done', triggerId: trigger.id, summary })
    return { ok: true, summary }
  }

  // ── 派活任务跟踪（mesh → 任务看板：状态 / 结果 / 完成后通知大总管会话） ──
  let lastMeshTrackAt = 0
  async function trackDispatchTasks(now = Date.now()) {
    if (toolDeps && !toolDeps.isAvailable('mesh')) return { checked: 0, skipped: 'mesh-unavailable' }
    if (now - lastMeshTrackAt < 60000) return { checked: 0 }
    lastMeshTrackAt = now
    // 实时读最新任务并逐条更新（不拿旧快照整表覆盖并发的老板操作）；已完成未通知的留着重试。
    // N14：续派回原任务的派活也用 meshTaskId 跟踪；不再只限 source=dispatch（恢复暂停任务时保留原来源/档案）。
    const pending = store.loadTasks().filter((t) => !t.archived && !isTaskClosedByArchivedSession(t) && t.meshTaskId && !t.meshMissing && (!t.trackedDone || !t.notified))
    if (!pending.length) return { checked: 0 }
    const finals = []
    let changed = 0
    for (const snapshot of pending) {
      try {
        const mt = await meshFetch('/tasks/' + encodeURIComponent(snapshot.meshTaskId), { timeoutMs: 8000 })
        let cur = store.loadTasks().find((x) => x.id === snapshot.id)
        if (!cur || cur.archived || isTaskClosedByArchivedSession(cur)) continue
        // 显式 newSession:true 新开的会话 id 自动回写：mesh 结果有 sessionId 直接用；DSH headless 的 sessionId 为 null → 按时间+cwd+首条消息hash 从 DSH 日志认领。
        let boundSession = ''
        const meshSessionId = mt.result && typeof mt.result === 'object' && mt.result.sessionId ? String(mt.result.sessionId) : ''
        if (!cur.dispatchSession && (meshSessionId || cur.pendingSessionBind || (cur.explicitNewSession && cur.agent === 'dsh'))) {
          if (meshSessionId && meshSessionId !== cur.previousDispatchSession) boundSession = meshSessionId
          else if (cur.agent === 'dsh' && (cur.pendingSessionBind || cur.explicitNewSession) && cur.dispatchMessageHash && cur.dispatchStartedAt) {
            try {
              const found = await findNewDshSession({ since: Number(cur.dispatchStartedAt), cwd: cur.dispatchCwd || '', messageHash: cur.dispatchMessageHash, excludeIds: [cur.previousDispatchSession].filter(Boolean) })
              if (found?.id) boundSession = found.id
            } catch { /* 新会话日志还没写好：下轮跟踪再试 */ }
          }
        }
        let resText = meshResultText(mt).slice(0, 800)
        if (!resText && mt.status === 'done' && cur.agent === 'opencode' && mt.result && mt.result.sessionId) {
          try { resText = (await opencodeLastReplyText(mt.result.sessionId)).slice(0, 800) } catch { /* ignore */ }
        }
        // 所有 await 完成后按最新任务/设置复核策略、歧义、pin 与人工改动，避免异步期间老板改策略/加锁/改卡仍用旧快照覆盖。
        cur = store.loadTasks().find((x) => x.id === snapshot.id)
        if (!cur || cur.archived || isTaskClosedByArchivedSession(cur)) continue
        const settingsNow = store.loadSettings()
        const policy = taskAdvancePolicy(cur, settingsNow)
        const pinnedStatus = Array.isArray(cur.pinnedFields) && cur.pinnedFields.includes('status')
        const pinnedNext = Array.isArray(cur.pinnedFields) && cur.pinnedFields.includes('nextStep')
        const ambiguous = !!cur.syncConflict?.ambiguous
        const autoAdvance = policy === 'auto' && !ambiguous
        const concurrentBoardChange = cur.status !== snapshot.status || String(cur.nextStep || '') !== String(snapshot.nextStep || '')
        // 自动任务被歧义待核实、status 被锁定，或异步期间看板已被用户改动时不自动改卡/发通知，只记录事实。
        const canChangeStatus = autoAdvance && !pinnedStatus && !concurrentBoardChange
        let mapped = meshStatusToTaskStatus(mt.status)
        if (cur.dispatchResumed && !['done', 'error', 'running', 'cancelled'].includes(mt.status)) mapped = 'doing'
        const patch = { id: cur.id }
        let boardTouched = false
        const conflictBefore = JSON.stringify(cur.syncConflict || null)
        if (canChangeStatus && cur.status !== mapped) {
          patch.status = mapped; patch.statusChangedAt = now; boardTouched = true
          updateTaskConflict(cur, { clearFields: ['status'], now })
        }
        if (autoAdvance && pinnedStatus && cur.status !== mapped) {
          updateTaskConflict(cur, { addFields: ['status'], observedNextStep: mt.status === 'done' ? '派活任务已完成（status 已锁定）' : '派活任务状态已变化（status 已锁定）', now })
        }
        if (cur.meshStatus !== mt.status) patch.meshStatus = mt.status
        // 派活已到终态但仍没绑定到新会话（例如显式 newSession 未生成/日志未匹配）：结束等待绑定，避免永久被视为在途而阻止归档收尾。
        if (!boundSession && cur.pendingSessionBind && ['done', 'error', 'cancelled'].includes(mt.status)) patch.pendingSessionBind = false
        if (boundSession) {
          patch.dispatchSession = boundSession
          patch.continued = true
          patch.pendingSessionBind = false
          patch.sessionBoundAt = now
          patch.sessionAuto = false
        }
        if (resText && cur.resultSummary !== resText) patch.resultSummary = resText
        if (mt.error && cur.error !== String(mt.error).slice(0, 300)) patch.error = String(mt.error).slice(0, 300)
        if (canChangeStatus) {
          let nextStep = cur.nextStep
          if (mt.status === 'running') nextStep = '正在执行（' + cur.agent + '）'
          else if (mt.status === 'done') nextStep = ''
          else if (mt.status === 'error') nextStep = '派活失败：' + String(mt.error || '未知错误').slice(0, 120) + '（可在会话里让大总管重试）'
          else if (mt.status === 'cancelled') nextStep = '本次派活已取消' + (mt.cancelReason ? '（' + mt.cancelReason + '）' : '') + '；如需继续请重新派活。'
          if (nextStep !== (cur.nextStep || '')) {
            if (pinnedNext) {
              // nextStep 被人工锁定：保留正式下一步，只写冲突提示；状态仍按授权正常推进。
              updateTaskConflict(cur, { addFields: ['nextStep'], observedNextStep: nextStep, now })
            } else {
              patch.nextStep = nextStep; boardTouched = true
              updateTaskConflict(cur, { clearFields: ['nextStep'], observedNextStep: nextStep, now })
            }
          }
        }
        if (mt.status === 'done' || mt.status === 'error') {
          if (canChangeStatus) {
            if (!cur.notified) finals.push({ ...cur, ...patch })
            if (cur.trackedDone !== true) patch.trackedDone = true // 通知失败重试时不改已有终态标记，避免每分钟刷新 updatedAt 反复出现 🔄
          } else {
            // observe/manual/歧义待核实/status锁定/异步期间人工改卡：只记录结果事实，不自动改状态/下一步、不发“任务有结果了”通知。
            if (cur.trackedDone !== true) patch.trackedDone = true
            if (cur.notified !== true) patch.notified = true
            if (autoAdvance && pinnedStatus && cur.status !== mapped) {
              updateTaskConflict(cur, { addFields: ['status'], observedNextStep: mt.status === 'done' ? '派活任务已完成（status 已锁定）' : '派活任务状态已变化（status 已锁定）', now })
            }
          }
        }
        if (mt.status === 'cancelled') {
          if (cur.trackedDone !== true) patch.trackedDone = true
          if (cur.notified !== true) patch.notified = true // 取消不发送完成通知，避免误报“任务完成”
          if (mt.cancelledAt && cur.cancelledAt !== mt.cancelledAt) patch.cancelledAt = mt.cancelledAt
          if (mt.cancelReason && cur.cancelReason !== mt.cancelReason) patch.cancelReason = mt.cancelReason
          if (cur.error && !mt.error) patch.error = ''
        }
        if (JSON.stringify(cur.syncConflict || null) !== conflictBefore) patch.syncConflict = cur.syncConflict || ''
        if (Object.keys(patch).some((k) => k !== 'id')) {
          const { id: patchId, ...fields } = patch
          // 只有真实看板字段（status/nextStep）变化才刷新 updatedAt；纯事实/冲突/内部标记用 patchTask(touch:false)。
          if (boardTouched) store.upsertTask(patch)
          else store.patchTask(patchId, fields, { touch: false })
          changed += 1
          if (boundSession) store.appendAudit({ type: 'dispatch_session_bound', taskId: cur.id, meshTaskId: cur.meshTaskId, sessionId: boundSession, source: meshSessionId ? 'mesh-result' : 'dsh-log' })
          if (mt.status === 'cancelled' && cur.meshStatus !== 'cancelled') store.appendAudit({ type: 'dispatch_tracked_cancelled', taskId: cur.id, meshTaskId: cur.meshTaskId, cancelReason: mt.cancelReason || 'user' })
        }
      } catch (e) {
        const em = String(e?.message || e)
        if (/^mesh 404\b/.test(em)) {
          // 网关重启/清理后旧任务查不到：按最新任务/设置守策略后标记，停止每分钟重试刷日志。
          const cur = store.loadTasks().find((x) => x.id === snapshot.id)
          if (!cur || cur.archived || isTaskClosedByArchivedSession(cur)) continue
          const settingsNow = store.loadSettings()
          const policy404 = taskAdvancePolicy(cur, settingsNow)
          const pinnedStatus = Array.isArray(cur.pinnedFields) && cur.pinnedFields.includes('status')
          const pinnedNext = Array.isArray(cur.pinnedFields) && cur.pinnedFields.includes('nextStep')
          const ambiguous = !!cur.syncConflict?.ambiguous
          const autoAdvance = policy404 === 'auto' && !ambiguous
          // 与主分支一致：异步请求在途期间若人工改了 status/nextStep，只记缺失事实，不再覆盖人工看板。
          const concurrentBoardChange = cur.status !== snapshot.status || String(cur.nextStep || '') !== String(snapshot.nextStep || '')
          const canChangeStatus = autoAdvance && !pinnedStatus && !concurrentBoardChange
          const errorText = 'mesh 已找不到这个任务（网关可能重启/清理），请在会话里让大总管重新派活'
          const patch = { error: errorText, meshMissing: true, trackedDone: true, pendingSessionBind: false }
          let boardTouched = false
          const conflictBefore = JSON.stringify(cur.syncConflict || null)
          const observed = 'mesh 已找不到这个任务'
          if (canChangeStatus) {
            if (cur.status !== 'waiting') { patch.status = 'waiting'; patch.statusChangedAt = now; boardTouched = true }
            const nextStep = '重新派活或标记完成'
            if ((cur.nextStep || '') !== nextStep) {
              if (pinnedNext) updateTaskConflict(cur, { addFields: ['nextStep'], observedNextStep: observed, now })
              else { patch.nextStep = nextStep; boardTouched = true; updateTaskConflict(cur, { clearFields: ['nextStep'], observedNextStep: observed, now }) }
            }
            if (pinnedStatus && cur.status !== 'waiting') updateTaskConflict(cur, { addFields: ['status'], observedNextStep: observed, now })
          } else {
            if (cur.notified !== true) patch.notified = true
            if (!concurrentBoardChange) {
              if (autoAdvance && pinnedStatus) updateTaskConflict(cur, { addFields: ['status'], observedNextStep: observed, now })
              if (policy404 === 'auto' && !ambiguous && pinnedNext) updateTaskConflict(cur, { addFields: ['nextStep'], observedNextStep: observed, now })
            }
          }
          if (JSON.stringify(cur.syncConflict || null) !== conflictBefore) patch.syncConflict = cur.syncConflict || ''
          if (canChangeStatus && boardTouched) store.upsertTask({ id: cur.id, ...patch })
          else store.patchTask(cur.id, patch, { touch: false })
          changed += 1
          store.appendAudit({ type: 'mesh_track_missing', taskId: cur.meshTaskId, title: cur.title })
        } else store.appendAudit({ type: 'mesh_track_error', taskId: snapshot.meshTaskId, error: em.slice(0, 160) })
      }
    }
    if (finals.length) {
      try {
        const sid = store.loadSettings().channels?.sessionId
        if (!sid) throw new Error('未配置投递会话 sessionId')
        const lines = finals.map((t) => '- [' + (t.status === 'done' ? '完成' : '失败') + '] ' + t.title + '（' + t.agent + ' · ' + t.meshTaskId + '）' + (t.resultSummary ? '：' + t.resultSummary.slice(0, 300) : '') + (t.error ? '：' + t.error.slice(0, 200) : ''))
        const snap = {}
        await deliverToSession(sid, '【大总管派活 · 任务有结果了】\n' + lines.join('\n') + '\n\n' + reportSuffix(now, snap, isGuidanceTarget(sid)) + '\n\n请在「任务」页确认，并按上面的汇报规范用大白话向老板汇报。')
        commitTaskBoardReport(snap)
        // 只标内部字段 notified，不经 upsertTask 刷新 updatedAt；否则刚提交的看板快照立即过期，下次汇报又把已通知结果标成🔄
        try {
          const fresh = store.loadTasks()
          for (const t of finals) { const cur = fresh.find((x) => x.id === t.id); if (cur) cur.notified = true }
          store.saveTasks(fresh)
        } catch { /* ignore */ }
        store.appendAudit({ type: 'dispatch_notified', tasks: finals.map((t) => t.meshTaskId) })
      } catch (e) { store.appendAudit({ type: 'dispatch_notify_error', error: String(e?.message || e).slice(0, 160) }) }
    }
    if (changed) store.appendAudit({ type: 'dispatch_tracked', changed })
    return { checked: pending.length, changed }
  }

  // 「值得做」发现即立刻提（2026-12-24 老板纠正：不限每天 1 条、不等心跳）。
  // 每次 tick 的发现流程后调用；投递失败会保留未通知状态，冷却 2 分钟后在下一次 tick 重试。
  async function flushSuggestionNotifications(now = Date.now()) {
    if (suggestionFlushActive) return { skipped: 'running' }
    suggestionFlushActive = true
    try {
      const settings = store.loadSettings()
      const mode = ['ask', 'research', 'do'].includes(settings.discovery?.mode) ? settings.discovery.mode : 'ask'
      // 注意：不在这里提前 return——要先让 pendingForNotify 清理过期建议（暂停期间也照常过期）
      if (mode === 'do') {
        const pend = proactive.pendingForNotify(now).filter((x) => x.status === 'pending')
        for (const sg of pend) {
          try { proactive.respondSuggestion({ id: sg.id, decision: 'accept', auto: true }) }
          catch (e) { store.appendAudit({ type: 'suggestion_auto_error', id: sg.id, error: String(e?.message || e).slice(0, 160) }) }
        }
      }
      let items = proactive.pendingForNotify(now)
      if (mode === 'do') items = items.filter((x) => x.status === 'accepted' && x.auto === true)
      if (!items.length) return { skipped: 'none' }
      const sid = settings.channels.sessionId
      if (!sid) return { skipped: 'no-session', ids: items.map((x) => x.id) }
      const text = proactive.suggestionPrompt(items, mode, { includeGuide: !isGuidanceTarget(sid) })
      if (!text) return { skipped: 'empty-prompt' }
      try {
        await deliverToSession(sid, text)
        const marked = proactive.markSuggestionsNotified(items.map((x) => x.id), now, mode)
        store.appendAudit({ type: 'suggestions_immediate', count: items.length, mode, ids: items.map((x) => x.id) })
        return { ok: true, count: marked.count, mode, ids: items.map((x) => x.id) }
      } catch (e) {
        proactive.noteSuggestionsNotifyFailed(items.map((x) => x.id), now, String(e?.message || e).slice(0, 160))
        return { ok: false, error: String(e?.message || e) }
      }
    } finally {
      suggestionFlushActive = false
    }
  }

  // ── 每晚维护：E5 增量了解你 → 经验复盘 → 主动建议评审（后台单飞，不阻塞 tick / 心跳 / 派活结果） ──
  const MAINTENANCE_CATCHUP_MS = 8 * 3600000
  const MAINTENANCE_RETRY_DELAYS_MS = [10, 20, 30, 60].map((m) => m * 60000)
  const MAINTENANCE_MAX_ATTEMPTS = 10
  const INSIGHT_RETRY_DELAYS_MS = [5, 10, 20, 30, 60].map((m) => m * 60000)
  const INSIGHT_MAX_RETRIES = 10
  function insightRetryDelay(retryCount) {
    const i = Math.min(Math.max(0, Number(retryCount) || 0), INSIGHT_RETRY_DELAYS_MS.length - 1)
    return INSIGHT_RETRY_DELAYS_MS[i]
  }
  function maintenanceRetryDelay(attempts) {
    const i = Math.min(Math.max(0, (Number(attempts) || 1) - 1), MAINTENANCE_RETRY_DELAYS_MS.length - 1)
    return MAINTENANCE_RETRY_DELAYS_MS[i]
  }
  // 自动重试计划：只有下一次重试仍落在某个补跑窗口（04:00 起 8 小时）内才承诺自动重试，避免 UI 虚假承诺。
  // attempts 只统计自动重试次数（手动「立即维护」不消耗自动重试额度）。
  function maintenanceRetryPlan(now, attempts, settings) {
    const autoAttempts = Math.max(0, Number(attempts) || 0)
    if (autoAttempts >= MAINTENANCE_MAX_ATTEMPTS) return { attempts: autoAttempts, nextRetryAt: 0 }
    const retryAt = now + maintenanceRetryDelay(Math.max(1, autoAttempts))
    const { due } = maintenanceLatestDue(retryAt, settings?.maintenance?.at || '04:00')
    return { attempts: autoAttempts, nextRetryAt: retryAt <= due + MAINTENANCE_CATCHUP_MS ? retryAt : 0 }
  }
  let maintenancePromise = null
  function maintenanceLatestDue(now, at) {
    const m = /^(\d{2}):(\d{2})$/.exec(String(at || '04:00'))
    const d = new Date(now)
    d.setHours(m ? Number(m[1]) : 4, m ? Number(m[2]) : 0, 0, 0)
    if (d.getTime() > now) {
      const prev = new Date(d)
      prev.setDate(prev.getDate() - 1)
      return { due: prev.getTime(), date: localDateString(prev) }
    }
    return { due: d.getTime(), date: localDateString(d) }
  }
  function maintenanceStageUpdate(date, stage, status, extra = {}) {
    try {
      const cur = store.loadMaintenance()
      store.saveMaintenance({ ...cur, date, stages: { ...(cur.stages || {}), [stage]: { status, at: Date.now(), ...extra } } })
      store.appendAudit({ type: `maintenance_stage_${status}`, date, stage, ...(extra.summary ? { summary: String(extra.summary).slice(0, 240) } : {}), ...(extra.error ? { error: String(extra.error).slice(0, 180) } : {}) })
    } catch { /* ignore */ }
  }
  async function runNightlyMaintenance(date, startedAt, { manual = false } = {}) {
    await reconcileArchivedTasksNow(startedAt || Date.now())
    const stages = {}
    const getConf = () => store.loadSettings().maintenance || {}
    let aborted = ''
    const abortReason = () => {
      if (stopped) return 'stopped'
      const s = store.loadSettings()
      if (!s.enabled) return 'master-disabled'
      if (!manual && s.maintenance?.enabled === false) return 'maintenance-disabled'
      const st = store.loadState()
      if (getOwnerRotation(st)?.status === 'requested' || getOwnerActivation(st)?.phase) return 'owner-rollover'
      return ''
    }
    const skipStage = (stage, reason, summary) => {
      stages[stage] = 'skipped'
      maintenanceStageUpdate(date, stage, 'skipped', { reason, summary: summary || `已中止：${reason}` })
    }
    const checkAbort = (stage) => {
      if (!aborted) aborted = abortReason()
      if (!aborted) return false
      skipStage(stage, aborted, `已中止：${aborted}`)
      return true
    }
    const conf0 = getConf()
    // 阶段 1：E5 增量了解你。等待后台 insight job 真正结束，避免复盘读到旧台账。
    if (checkAbort('insight')) {
      /* 已中止，下面阶段也会跳过 */
    } else if (conf0.insight === false) {
      skipStage('insight', 'off', '已关闭')
    } else {
      maintenanceStageUpdate(date, 'insight', 'running')
      try {
        const r = await collectCandidates('session', store.loadSettings(), { llmInsight: true })
        let status = (r.errors && Object.keys(r.errors).length) ? 'error' : 'done'
        if (status === 'done') {
          const deadline = Date.now() + 15 * 60 * 1000
          for (;;) {
            const js = store.loadLedger()?.job?.status
            if (js === 'running') {
              if (Date.now() >= deadline) { status = 'timeout'; break }
              await new Promise((resolve) => setTimeout(resolve, 1000))
              continue
            }
            if (js === 'error') status = 'error'
            break
          }
        }
        stages.insight = status
        maintenanceStageUpdate(date, 'insight', status, { summary: r.note || '', ...(status !== 'done' ? { error: status === 'timeout' ? '了解你任务等待超时' : ((r.errors && Object.values(r.errors).join('；')) || '了解你任务失败') } : {}) })
      } catch (e) {
        stages.insight = 'error'
        maintenanceStageUpdate(date, 'insight', 'error', { error: String(e?.message || e).slice(0, 200) })
      }
    }
    // 阶段 2：经验复盘。盘点未正常完成（超时/失败/缺失）时只做保守复盘，不把未核对的任务状态当事实。
    const expConf = store.loadSettings().experience || {}
    if (checkAbort('experience')) {
      /* 已中止 */
    } else if (getConf().experience === false) {
      skipStage('experience', 'off', '已关闭')
    } else if (expConf.enabled === false) {
      skipStage('experience', 'experience-disabled', '经验学习已关闭')
    } else if (expConf.autoWrite === false) {
      skipStage('experience', 'auto-write-off', '自动复盘并写入已关闭（可手动“立即复盘”）')
    } else if (getConf().insight !== false && !['done', 'skipped'].includes(stages.insight)) {
      skipStage('experience', 'insight-not-ready', '了解你尚未完成，跳过经验复盘')
    } else {
      const nr = store.loadState().nightlyReconcile
      const recOk = !!(nr && nr.date === date && nr.status === 'done')
      maintenanceStageUpdate(date, 'experience', 'running', { summary: recOk ? '' : '任务盘点未确认，保守复盘' })
      try {
        const r = await experience.reviewNow({ force: true, manual: false, conservative: !recOk, now: Date.now() })
        const status = r?.busy ? 'skipped' : (r?.ok ? (r?.skipped ? 'skipped' : 'done') : (r?.skipped === 'disabled' || r?.skipped === 'llm' ? 'skipped' : 'error'))
        stages.experience = status
        maintenanceStageUpdate(date, 'experience', status, { summary: r?.summary || '', ...(r?.error ? { error: String(r.error).slice(0, 180) } : {}), conservative: !recOk })
      } catch (e) {
        stages.experience = 'error'
        maintenanceStageUpdate(date, 'experience', 'error', { error: String(e?.message || e).slice(0, 200), conservative: !recOk })
      }
    }
    // 阶段 3：主动建议评审；完成后立即 flush 通知（不等心跳）
    const insightStillRunning = getConf().insight !== false && store.loadLedger()?.job?.status === 'running'
    if (checkAbort('discovery')) {
      /* 已中止 */
    } else if (insightStillRunning) {
      skipStage('discovery', 'insight-still-running', '了解你后台任务仍在运行，跳过主动建议评审')
    } else if (getConf().discovery === false || store.loadSettings().discovery?.enabled === false) {
      skipStage('discovery', 'off', '已关闭')
    } else {
      maintenanceStageUpdate(date, 'discovery', 'running')
      try {
        // scheduled：只绕过“每天一次”的间隔门控；仍尊重暂停、未变化跳过、LLM/总开关，避免每晚无新数据也白调模型
        const r = await proactive.maybeRunDiscovery(Date.now(), { scheduled: true })
        try { await flushSuggestionNotifications(Date.now()) } catch { /* own retry state */ }
        const status = r?.ok === false || r?.error ? 'error' : (r?.skipped ? 'skipped' : 'done')
        stages.discovery = status
        maintenanceStageUpdate(date, 'discovery', status, { summary: r?.skipped ? String(r.skipped) : (Number.isFinite(r?.candidates) ? `候选 ${r.candidates} 条` : ''), ...(r?.error ? { error: String(r.error).slice(0, 180) } : {}) })
      } catch (e) {
        stages.discovery = 'error'
        maintenanceStageUpdate(date, 'discovery', 'error', { error: String(e?.message || e).slice(0, 200) })
      }
    }
    const hasErr = Object.values(stages).some((s) => s === 'error' || s === 'timeout')
    const hasAbort = !!aborted
    const cur = store.loadMaintenance()
    const status = (hasErr || hasAbort) ? 'partial' : 'done'
    const settingsEnd = store.loadSettings()
    // 失败/超时（非主动中止）且仍在当日补跑窗口内：稍后自动重试，别让一次 429 把整天打断；成功/重试用尽则停。
    const plan = maintenanceRetryPlan(Date.now(), cur.attempts, settingsEnd)
    const attempts = plan.attempts
    const nextRetryAt = hasErr && !hasAbort && settingsEnd.enabled && settingsEnd.maintenance?.enabled !== false ? plan.nextRetryAt : 0
    store.saveMaintenance({ ...cur, date, status, finishedAt: Date.now(), stages: { ...(cur.stages || {}) }, error: hasAbort ? `已中止：${aborted}` : (hasErr ? '部分阶段失败或超时' : ''), attempts, nextRetryAt })
    store.appendAudit({ type: hasErr || hasAbort ? 'maintenance_partial' : 'maintenance_finished', date, stages, attempts, nextRetryAt, aborted: aborted || undefined, durationMs: Date.now() - startedAt })
    return { ok: !hasErr && !hasAbort, date, stages }
  }
  function maintenanceBlockedReason(now, settings = store.loadSettings(), opts = {}) {
    if (stopped) return 'stopped'
    if (!settings.enabled) return 'disabled'
    const conf = settings.maintenance || {}
    if (!conf.enabled && !opts.manual) return 'disabled'
    if (onboardingStageOf(settings) !== 'ready') return 'onboarding'
    if (maintenancePromise) return 'running'
    const state = store.loadState()
    if (inspectNightlyReconcile(state, now).phase !== 'none') return 'reconcile-active'
    if (getOwnerRotation(state)?.status === 'requested' || getOwnerActivation(state)?.phase) return 'rollover-pending'
    try { if (backup?.getStatus?.(settings)?.running) return 'backup-running' } catch { /* ignore */ }
    return ''
  }
  function maybeStartMaintenance(now = Date.now()) {
    const settings = store.loadSettings()
    const conf = settings.maintenance || {}
    if (stopped) return { skipped: 'stopped' }
    if (!conf.enabled) return { skipped: 'disabled' }
    const { due, date } = maintenanceLatestDue(now, conf.at)
    if (now > due + MAINTENANCE_CATCHUP_MS) return { skipped: 'outside-catchup-window' }
    const cur = store.loadMaintenance()
    let attempts = 1
    if (cur.date === date) {
      if (cur.status === 'done' || cur.status === 'missed') return { skipped: 'done-today' }
      if (cur.status === 'running' && maintenancePromise) return { skipped: 'running' }
      if (cur.status === 'partial' || cur.status === 'failed') {
        // 当天失败后在窗口内按 nextRetryAt 自动重试；成功或次数用尽不再跑
        const used = Number(cur.attempts) || 0
        if (used >= MAINTENANCE_MAX_ATTEMPTS) return { skipped: 'retry-exhausted' }
        const nra = Number(cur.nextRetryAt) || 0
        if (nra > 0 && now < nra) return { skipped: 'retry-wait', nextRetryAt: nra }
        if (nra <= 0 && used > 0) return { skipped: 'retry-stopped' }
        // used === 0 且没有 nextRetryAt：旧格式记录（或手动失败后未排期），窗口内允许立即补跑
      }
      attempts = (Number(cur.attempts) || 0) + 1
    }
    const blocked = maintenanceBlockedReason(now, settings)
    if (blocked) return { skipped: blocked }
    const state = { date, status: 'running', startedAt: now, finishedAt: 0, stages: {}, error: '', attempts, nextRetryAt: 0 }
    store.saveMaintenance(state)
    store.appendAudit({ type: 'maintenance_started', date, attempts })
    maintenancePromise = Promise.resolve().then(() => runNightlyMaintenance(date, now, { manual: false })).catch((e) => {
      const c = store.loadMaintenance(); const plan = maintenanceRetryPlan(Date.now(), c.attempts, store.loadSettings()); const n = plan.attempts
      const nextRetryAt = plan.nextRetryAt
      store.saveMaintenance({ ...c, date, status: 'failed', finishedAt: Date.now(), error: String(e?.message || e).slice(0, 240), attempts: n, nextRetryAt })
      store.appendAudit({ type: 'maintenance_failed', date, error: String(e?.message || e).slice(0, 200), attempts: n, nextRetryAt })
      return { ok: false, error: String(e?.message || e) }
    }).finally(() => { maintenancePromise = null })
    return { started: true, date }
  }
  async function runMaintenanceNow() {
    const blocked = maintenanceBlockedReason(Date.now(), store.loadSettings(), { manual: true })
    if (blocked) return { ok: false, skipped: blocked, summary: `现在无法立即维护：${blocked}`, status: store.loadMaintenance() }
    const now = Date.now()
    const date = localDateString(new Date(now))
    const prev = store.loadMaintenance()
    const attempts = (prev.date === date ? (Number(prev.attempts) || 0) : 0) // 手动运行不消耗自动重试额度
    store.saveMaintenance({ date, status: 'running', startedAt: now, finishedAt: 0, stages: {}, error: '', attempts, nextRetryAt: 0 })
    store.appendAudit({ type: 'maintenance_started', date, manual: true, attempts })
    maintenancePromise = Promise.resolve().then(() => runNightlyMaintenance(date, now, { manual: true })).catch((e) => {
      const c = store.loadMaintenance(); const plan = maintenanceRetryPlan(Date.now(), c.attempts, store.loadSettings()); const n = plan.attempts
      const nextRetryAt = plan.nextRetryAt
      store.saveMaintenance({ ...c, date, status: 'failed', finishedAt: Date.now(), error: String(e?.message || e).slice(0, 240), attempts: n, nextRetryAt })
      store.appendAudit({ type: 'maintenance_failed', date, error: String(e?.message || e).slice(0, 200), attempts: n, nextRetryAt })
      return { ok: false, error: String(e?.message || e) }
    }).finally(() => { maintenancePromise = null })
    return { ok: true, started: true, summary: '已开始每晚维护（后台运行，可在设置页查看进度）', status: store.loadMaintenance() }
  }

  async function tick() {
    if (running) return { skipped: true }
    running = true
    try {
      let settings = store.loadSettings()
      let backupKicked = false
      const kickBackupOnce = () => {
        if (backupKicked || !backup) return
        backupKicked = true
        // 数据备份独立于巡检/了解你节奏；但 N16 每晚盘点期间延后，等盘点 finish/超时后的下个 tick 再开始，不并行写盘。
        try { backup.kick(settings, Date.now(), { reason: 'scheduled' }) }
        catch (e) { store.appendAudit({ type: 'backup_schedule_error', error: String(e?.message || e).slice(0, 180) }) }
      }
      // 盘点运行中即使老板随后关了总开关/进入其它阶段，也先冻结备份与自动流程到 finish/超时，不能提前解冻。
      const preNight = inspectNightlyReconcile(store.loadState(), Date.now())
      if (preNight.phase === 'active') return { skipped: 'nightly-reconcile', deadlineAt: preNight.rec.deadlineAt }
      if (preNight.phase === 'expired') timeoutNightlyReconcile(store, Date.now())
      if (!settings.enabled) { kickBackupOnce(); return { disabled: true } }
      const stage = onboardingStageOf(settings)
      // 首次欢迎引导完成前只展示欢迎页/空白面板：不扫描旧会话、不跑自动巡检、不调用模型、不生成建议。
      if (stage === 'welcome') { kickBackupOnce(); return { skipped: 'onboarding' } }
      // 首次「了解你」期间只允许首轮会话摘要/归并，其余巡检、发现、建档、关注、同步全部不启动。
      if (stage === 'learning') {
        kickBackupOnce()
        const stL = store.loadState()
        if (stL.learningReportPending) {
          const p = stL.learningReportPending
          if (Number(p.sentAt) && Date.now() - Number(p.sentAt) > 120000) {
            try { await sendLearningReportPrompt(settings.channels?.sessionId, p) } catch (e) { store.appendAudit({ type: 'learning_report_resend_error', error: String(e?.message || e).slice(0, 160) }) }
          }
          return { skipped: 'learning-report' }
        }
        const lgL = store.loadLedger()
        if (lgL.job?.status === 'running') {
          try { if (!insightJobActive) void insightJobLoop() } catch (e) { store.appendAudit({ type: 'learning_job_resume_error', error: String(e?.message || e).slice(0, 160) }) }
          return { skipped: 'learning', running: true }
        }
        if (Date.now() - (Number(stL.learningRetryAt) || 0) >= 60000) {
          stL.learningRetryAt = Date.now()
          store.saveState(stL)
          try { await beginLearningInsight() } catch (e) { store.appendAudit({ type: 'learning_retry_error', error: String(e?.message || e).slice(0, 160) }) }
        }
        return { skipped: 'learning' }
      }
      // N17 中断恢复：先收尾/清理上次未完成的候选切换，再进入正常调度。成功收尾会写 ownerRolloverPatrolPending，由下方显式消费。
      try {
        const recovered = await ownerLifecycle.recoverOwnerSessionActivation()
        if (recovered?.handled) settings = store.loadSettings()
      } catch (e) { store.appendAudit({ type: 'owner_session_rollover_recover_error', error: String(e?.message || e).slice(0, 180) }) }
      // 备份独立性：ready 常态不因 owner 会话/工作区/盘点准备而延后；仅当确实要开始盘点（03窗口到期/手动/还原标记）时等 finish/超时。
      const readyState = store.loadState()
      const readyNight = inspectNightlyReconcile(readyState, Date.now())
      const restoreMark = peekRestoreReconcileMarker(store.dataDir)
      const backupEligibleNow = readyNight.phase !== 'due' && !(restoreMark && !restoreMark.consumedAt)
      // N17：同一个大总管换新工作会话。请求可能来自大总管工具或上下文压力探测；只在本轮结束、旧会话空闲后执行。
      // 等待旧会话空闲时不往旧会话塞自动消息，但备份独立照常；超过15分钟仍未空闲则取消失败等老板明确重试，避免永久卡住自动化。
      const rotationRequest = getOwnerRotation(readyState)
      if (rotationRequest && rotationRequest.status === 'requested') {
        const rot = await ownerLifecycle.tryRequestedOwnerSessionRollover()
        if (rot.waiting) {
          if (backupEligibleNow) kickBackupOnce()
          return { skipped: 'owner-session-rollover-waiting' }
        }
        // 不论成功/失败/过期/stale，非 waiting 后都重新读配置，避免本 tick 余下流程拿旧 sessionId 误投。
        settings = store.loadSettings()
      }
      if (backupEligibleNow) kickBackupOnce()
      // N16 补：备份还原/恢复成功后 worker 会留标记；重启后首个 ready tick 不等到03点，立即请求同一套任务盘点（消费成功才标已处理）。
      if (restoreMark && !restoreMark.consumedAt) {
        const rr = requestNightlyReconcile(store, Date.now(), { reason: 'backup_restore' })
        if (rr.ok) {
          markRestoreReconcileMarkerConsumed(store.dataDir, Date.now(), { consumedBy: 'nightly-reconcile' })
          store.appendAudit({ type: 'nightly_reconcile_requested_from_restore', jobId: restoreMark.jobId, snapshotId: restoreMark.snapshotId, categories: restoreMark.categories })
        }
      }
      if (!settings.channels.sessionId) { const sid = await ownerLifecycle.ensureOwnerSession(); if (sid) settings = store.loadSettings() }
      if (settings.channels.sessionId) {
        try {
          const wr = get('workspaceRegistry'); const list = wr?.list?.() || []
          const osid = settings.channels.sessionId
          if (list.length && !list.some((w) => (w.sessionIds || []).includes(osid))) {
            // 轮换失败后冷却 10 分钟：连 attach 都不重试，避免每 30s 刷 owner_session_attach_error
            const stCo = store.loadState()
            const repairTryAt = getOwnerRetryAt(stCo, OWNER_RETRY_KIND.WORKSPACE_REPAIR)
            const cooling = repairTryAt && Date.now() - repairTryAt < 10 * 60000
            if (!cooling) {
              const ws = await attachOwnerSessionToWorkspace(osid, settings)
              if (!ws) {
                const nsid = await ownerLifecycle.rotateOwnerSessionToWorkspace(osid, settings)
                if (nsid) { settings = store.loadSettings(); store.appendAudit({ type: 'owner_session_owner_switched', from: osid, to: nsid }) }
              }
            }
          }
        } catch (e) { store.appendAudit({ type: 'owner_session_workspace_error', error: String(e?.message || e).slice(0, 160) }) }
      }
      // 统一清理队列：旧 owner 与失败空白候选都只通过 pendingOwnerCleanup 归档，失败留队下轮重试。
      try { await ownerLifecycle.processOwnerArchiveQueue() } catch (e) { store.appendAudit({ type: 'owner_session_archive_error', error: String(e?.message || e).slice(0, 180) }) }
      const state = store.loadState()
      const now = Date.now()
      await reconcileArchivedTasksNow(now)
      // N16：每晚 03:00–03:59 首次到期 → 发任务状态盘点指令并进入冻结；成功后本轮不跑探针/巡检/备份，等 dazongguan_reconcile finish 后才恢复。
      const night = inspectNightlyReconcile(state, now)
      if (night.phase === 'expired') timeoutNightlyReconcile(store, now)
      else if (night.phase === 'due') {
        // 维护正在后台跑（例如手动在 03 点前启动）：等维护收尾后再盘点，避免盘点冻结与后台写入并发。
        if (maintenancePromise) return { skipped: 'maintenance-running', date: night.date }
        const sid = settings.channels?.sessionId
        if (sid) {
          const runRec = beginNightlyReconcile(store, now, night.date)
          try {
            const promptTasks = store.loadTasks()
            const stN = store.loadState()
            const missingCandidates = collectMissingTaskCandidates(promptTasks, store.loadLedger(), store.loadDossiers(), stN.reconcileMissing || {})
            await deliverToSession(sid, buildNightlyReconcilePrompt(promptTasks, now, { missingCandidates, runId: runRec.runId }) + '\n\n' + reportSuffix(now, {}, isGuidanceTarget(sid)))
            store.appendAudit({ type: 'nightly_reconcile_dispatched', date: night.date, taskCount: promptTasks.filter((t) => t && !t.archived && !isTaskClosedByArchivedSession(t)).length, missingCandidateCount: missingCandidates.length, ...(night.rec?.requestedBy ? { requestedBy: night.rec.requestedBy } : {}) })
            // 新会话的首轮立即巡检如果正好赶在夜间盘点/还原触发时点，盘点提示本身就是更完整的巡检：成功收下后消费标志并审计。
            if (getOwnerRolloverPatrol(store.loadState())?.sessionId === sid) {
              clearOwnerRolloverPatrol(store)
              store.appendAudit({ type: 'owner_session_rollover_immediate_check', triggerId: 'nightly-reconcile', summary: '切换后立即发送夜间任务盘点', ok: true, via: 'nightly' })
            }
            return { skipped: 'nightly-reconcile-started', date: night.date }
          } catch (e) {
            failNightlyReconcile(store, Date.now(), e?.message || e)
          }
        }
      }
      kickBackupOnce()
      const list = store.loadTriggers().filter((t) => t.enabled !== false)
      // N17：换会话后的第一次巡检是持久化待办，不靠局部变量跨分支传递；只有成功送达才消费，失败留待下一 tick。
      let rolloverPatrol = getOwnerRolloverPatrol(store.loadState())
      if (rolloverPatrol && rolloverPatrol.sessionId !== settings.channels.sessionId) {
        clearOwnerRolloverPatrol(store)
        store.appendAudit({ type: 'owner_session_rollover_check_skipped', reason: 'owner_changed' })
        rolloverPatrol = null
      } else if (rolloverPatrol && !list.some((t) => t.id === 'E2')) {
        clearOwnerRolloverPatrol(store)
        store.appendAudit({ type: 'owner_session_rollover_check_skipped', reason: 'E2_disabled' })
        rolloverPatrol = null
      }
      // agent-mesh 派活结果：独立事件路径，放在长时间巡检/维护之前处理，不受合并后的任务巡检或每晚维护影响。
      try { await trackDispatchTasks(now) } catch (e) { store.appendAudit({ type: 'mesh_track_error', error: String(e?.message || e).slice(0, 160) }) }
      try { pruneOldEventsNow(now) } catch { /* ignore */ }
      // N15：确定性任务运行时先做探针与完成验收（不调 LLM）；有到期工作单时，本轮 E2 不等整点、立即强制唤醒。
      // 工作单靠 E2 唤醒大总管执行；E2 被停用时不能把任务改成 doing 后无人派活，整个运行时随 E2 一起停。
      let runtimeStats = null
      try { if (list.some((t) => t.id === 'E2')) runtimeStats = await sweepTaskRuntime(store, now) }
      catch (e) { store.appendAudit({ type: 'runtime_error', error: String(e?.message || e).slice(0, 180) }) }
      if (runtimeStats && Object.values(runtimeStats).some((n) => Number(n) > 0)) store.appendAudit({ type: 'runtime_tick', ...runtimeStats })
      try { maybeResumeInsightJob(now) } catch { /* ignore */ }
      try { await runLiveEvidenceNow(now) } catch (e) { try { store.appendAudit({ type: 'live_evidence_error', stage: 'tick', error: String(e?.message || e).slice(0, 160) }) } catch { /* ignore */ } }
      let ran = 0
      for (const t of list) {
        const urgentRuntime = t.id === 'E2' && dueRuntimeWork(now, settings).length > 0
        const rolloverCheck = t.id === 'E2' && !!rolloverPatrol
        if (!rolloverCheck && !urgentRuntime && !dueForTrigger(t, settings, state, now)) continue
        const res = await runTrigger(t, { ...(urgentRuntime ? { runtimeUrgent: true } : {}), ...(rolloverCheck ? { rolloverCheck: true, sessionIdOverride: settings.channels.sessionId } : {}) })
        if (rolloverCheck) {
          const failed = res?.ok === false || /(?:^|：)(?:唤醒失败|出错：)|投递失败|未送达/.test(String(res?.summary || ''))
          store.appendAudit({ type: 'owner_session_rollover_immediate_check', triggerId: t.id, summary: res?.summary || '', ok: !failed })
          if (failed) {
            // 巡检提示没送到新会话不算完成：撤掉本轮 lastRun 标记，让下一 tick 的到点判断继续重试，不能等到下一个整点。
            try { const fx = store.loadState(); if (fx.triggerLastRun) { delete fx.triggerLastRun[t.id]; store.saveState(fx) } } catch { /* next tick still sees summary; no worse */ }
          } else {
            try { clearOwnerRolloverPatrol(store) } catch { /* best effort */ }
          }
        }
        ran += 1
      }
      // 主动建议/经验复盘的定时触发已合并进每晚维护；这里只补投失败等待通知的旧建议（不调用 LLM）。
      try { void flushSuggestionNotifications(now).catch((e) => store.appendAudit({ type: 'suggestion_flush_error', error: String(e?.message || e).slice(0, 160) })) } catch { /* ignore */ }
      // 每晚维护（E5 增量了解你 → 经验复盘 → 主动建议评审）：后台单飞，不 await、不阻塞心跳/任务巡检/派活结果。
      try { maybeStartMaintenance(now) } catch (e) { store.appendAudit({ type: 'maintenance_start_error', error: String(e?.message || e).slice(0, 160) }) }
      lastTickAt = Date.now()
      const lastSyncTry = Math.max(Number(state.lastSyncAt) || 0, Number(state.lastSyncAttemptAt) || 0)
      if (settings.sync?.enabled && settings.sync.url && now - lastSyncTry >= (settings.sync.intervalMinutes || 5) * 60000) {
        try { await sync.syncNow(settings); store.appendAudit({ type: 'sync_done' }) }
        catch (e) { store.appendAudit({ type: 'sync_error', error: String(e?.message || e).slice(0, 160) }) }
      }
      return { ran }
    } finally {
      running = false
    }
  }

  function start() {
    if (tickTimer) return
    stopped = false
    tickTimer = setInterval(() => { void tick() }, 30000)
    bootTimer = setTimeout(() => { void tick() }, 15000)
  }
  function stop() {
    stopped = true
    if (tickTimer) clearInterval(tickTimer)
    if (bootTimer) clearTimeout(bootTimer)
    tickTimer = null
    bootTimer = null
  }

  async function confirmEvent(eventId) {
    const ev = store.loadEvent ? store.loadEvent(eventId) : store.loadEvents().find((x) => x.id === eventId)
    if (!ev) return { ok: false, error: 'not found' }
    if (ev.status !== 'awaiting_confirm') return { ok: false, error: '该事件不在待确认状态' }
    const settings = store.loadSettings()
    const trigger = store.loadTriggers().find((t) => t.id === ev.triggerId) || { id: ev.triggerId, action: ev.action, level: ev.level, params: {} }
    const r = await executeAction(ev, trigger, settings)
    const updated = store.updateEvent(ev.id, r.ok ? { status: 'new', confirmedAt: Date.now(), delivered: true, delivery: r.detail } : { deliveryError: r.error })
    store.appendAudit({ type: 'event_confirm', eventId: ev.id, ok: r.ok, detail: r.detail || r.error })
    return { ok: r.ok, error: r.error, event: updated }
  }

  // 只有首次「了解你」阶段可用的启动/重试：只跑会话收集（E5 的 collectCandidates），完全不碰其它触发器。
  async function beginLearningInsight() {
    const settings = store.loadSettings()
    if (onboardingStageOf(settings) !== 'learning') return { ok: false, skipped: 'not-learning', summary: '当前不在了解你阶段' }
    const st = store.loadState()
    if (st.learningReportPending) {
      if (Number(st.learningReportPending.sentAt) && Date.now() - Number(st.learningReportPending.sentAt) > 120000) {
        try { await sendLearningReportPrompt(settings.channels?.sessionId, st.learningReportPending) } catch (e) { store.appendAudit({ type: 'learning_report_resend_error', error: String(e?.message || e).slice(0, 160) }) }
      }
      return { ok: true, summary: '正在整理了解报告' }
    }
    const lg = store.loadLedger()
    if (lg.job?.status === 'running') {
      if (!insightJobActive) void insightJobLoop()
      return { ok: true, summary: '正在了解你' }
    }
    try {
      const res = await collectCandidates('session', settings, { llmInsight: true })
      return { ok: true, summary: res.note || '正在了解你' }
    } catch (e) {
      store.appendAudit({ type: 'learning_start_error', error: String(e?.message || e).slice(0, 160) })
      return { ok: false, error: String(e?.message || e).slice(0, 160) }
    }
  }

  async function startLearning() {
    if (running) return { ok: false, busy: true, summary: '正在了解你，请稍等' }
    running = true
    try { return await beginLearningInsight() } finally { running = false }
  }

  async function runAllNow() {
    const settings = store.loadSettings()
    const stage = onboardingStageOf(settings)
    if (stage !== 'ready') return { skipped: stage === 'learning' ? 'learning' : 'onboarding', results: [] }
    const triggers = store.loadTriggers().filter((t) => t.enabled !== false && t.kind !== 'watch')
    const results = []
    for (const t of triggers) results.push({ id: t.id, ...(await runTrigger(t, { manual: true })) })
    return { results }
  }

  // 手动「立即巡检 / 运行某个规则」与后台 30s tick 互斥，避免并发重复投递/重复派活/洞察互相覆盖
  async function runManual(triggerId = '') {
    if (running) return { ok: false, busy: true, summary: '巡检正在进行中，请稍后再试' }
    const bootSettings = store.loadSettings()
    const bootStage = onboardingStageOf(bootSettings)
    if (bootStage === 'welcome') return { ok: false, skipped: 'onboarding', summary: '请先完成首次欢迎引导，之后才会开始巡检。' }
    if (bootStage === 'learning') return { ok: false, skipped: 'learning', summary: '请稍等，我还在了解你；完成后我会先给你报告，再开始工作。' }
    if (!bootSettings.enabled) return { ok: false, skipped: 'disabled', summary: '大总管已关闭' }
    running = true
    try {
      if (triggerId) {
        if (triggerId === 'E5') {
          // 兼容手动「重新了解你」：E5 已不再作为独立定时触发器，但手动按钮仍走同一个增量/全量收集入口。
          const r = await collectCandidates('session', bootSettings, { llmInsight: true })
          const errs = Object.values(r.errors || {})
          return { ok: !errs.length, id: 'E5', summary: r.note || (errs.length ? errs.join('；') : '正在了解你') }
        }
        const trigger = store.loadTriggers().find((x) => x.id === triggerId)
        if (!trigger) throw new Error('没有这个事件规则')
        return await runTrigger(trigger, { manual: true })
      }
      return await runAllNow()
    } finally { running = false }
  }

  // ── 用户习惯提示词注入（只给「大总管」会话；agent/pre-step） ──────────────
  const HABITS_SOURCE = 'dazongguan-habits'
  function habitsInjectionText() {
    return ownerGuidanceText()
  }
  async function habitInjectionPreStep(payload, next) {
    const decision = await next()
    try {
      const sid = payload?.agent?.session?.id
      const conf = store.loadSettings()
      const owner = conf.channels?.sessionId
      const stateNow = store.loadState()
      const isOwner = !!sid && sid === owner
      // 所有接管都先让候选收下提示、成功后再切 settings：候选在 activation.phase=switching 期间也必须有资格拿到习惯注入。
      if (!isGuidanceTarget(sid, conf)) return decision
      if (isOwner && conf.enabled) {
        try {
          const sample = get('tokenMeter')?.contextPressure?.(payload.agent.session)
          if (shouldAutoRequestOwnerRollover(stateNow, sample, Date.now())) {
            requestOwnerSessionRollover(store, { reason: 'context_pressure', ratio: ownerPressureRatio(sample), fromSessionId: sid, requestedBy: 'context_pressure' })
          }
        } catch { /* 压力服务不可用不影响正常回复；仍可手动换会话 */ }
      }
      // DSH 有 systemPrompt 服务时，规则只作为系统提示 section 保留一份；不再每步追加 user/message。
      // 仅当旧版宿主没有 systemPrompt、section 注册失败时，才退回旧的 pre-step 用户消息注入。
      if (promptGuidanceActive) return decision
      if (!decision || decision.kind === 'reject' || !Array.isArray(decision.messages)) return decision
      const text = habitsInjectionText()
      if (!text) return decision
      const mine = decision.messages.filter((m) => m?.source?.kind === HABITS_SOURCE)
      const same = mine.length === 1 && Array.isArray(mine[0].content) && mine[0].content.some((c) => c && c.type === 'text' && c.text === text)
      if (same) return decision
      const rest = decision.messages.filter((m) => m?.source?.kind !== HABITS_SOURCE)
      rest.push({ id: crypto.randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: HABITS_SOURCE } })
      return { ...decision, messages: rest }
    } catch (e) {
      try { store.appendAudit({ type: 'habits_inject_error', error: String(e?.message || e).slice(0, 160) }) } catch {}
      return decision
    }
  }
  try { ctx.on('agent/pre-step', habitInjectionPreStep) } catch (e) { try { store.appendAudit({ type: 'habits_inject_register_error', error: String(e?.message || e).slice(0, 160) }) } catch {} }
  try {
    if (!installOwnerGuidanceSection(ctx) && typeof ctx.inject === 'function') {
      ctx.inject(['systemPrompt'], (scoped) => { installOwnerGuidanceSection(scoped) })
    }
  } catch (e) { try { store.appendAudit({ type: 'owner_guidance_section_error', error: String(e?.message || e).slice(0, 160) }) } catch {} }

  // 首次「了解你」时大总管会话的任何对话都用固定回执（llm/stream 直接短路，不调用模型）；
  // 报告请求用随机 nonce 对应 state.learningReportPending，由引擎给出含卡片的了解报告并在完成后自动解锁。
  function messageTextOf(m) {
    const c = m?.content
    if (typeof c === 'string') return c
    if (!Array.isArray(c)) return ''
    return c.map((b) => typeof b === 'string' ? b : String(b?.text || '')).join('\n')
  }

  function syntheticTextStream(text) {
    const value = String(text || '')
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: value }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: value } }
      yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  }

  function learningReportStream(pending) {
    const value = String(pending?.text || '')
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: value }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: value } }
      yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
      let unlocked = false
      const st = store.loadState()
      if (st.learningReportPending && st.learningReportPending.nonce === pending?.nonce) {
        delete st.learningReportPending
        st.learningReportDoneAt = Date.now()
        store.saveState(st)
        if (onboardingStageOf(store.loadSettings()) === 'learning') {
          store.saveSettings({ onboardingStage: 'ready' })
          const ledger = store.loadLedger()
          store.appendAudit({ type: 'onboarding_learning_done', sessions: ledger.sessionCount || 0, items: (ledger.items || []).length })
          unlocked = true
        }
      }
      if (unlocked) {
        const timer = setTimeout(() => { void postLearningWork(Date.now()) }, 0)
        if (timer?.unref) timer.unref()
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  }

  function learningStreamHandler(options, next) {
    try {
      const settings = store.loadSettings()
      if (onboardingStageOf(settings) !== 'learning') return next()
      const owner = String(settings.channels?.sessionId || '')
      if (!owner || String(options?.sessionId || '') !== owner) return next()
      const st = store.loadState()
      const pending = st.learningReportPending
      if (pending) {
        const msgs = Array.isArray(options?.messages) ? options.messages : []
        if (msgs.some((m) => m?.role === 'user' && messageTextOf(m).includes(pending.nonce))) return learningReportStream(pending)
      }
      if (!st.learningIntroDone) {
        const st2 = store.loadState()
        if (!st2.learningIntroDone) {
          st2.learningIntroDone = true
          st2.learningIntroAt = Date.now()
          store.saveState(st2)
          return syntheticTextStream(LEARNING_INTRO_TEXT)
        }
      }
      return syntheticTextStream(learningWaitReply({ job: store.loadLedger().job, reportPending: Boolean(store.loadState().learningReportPending) }))
    } catch (e) {
      try { store.appendAudit({ type: 'learning_stream_error', error: String(e?.message || e).slice(0, 160) }) } catch {}
      return next()
    }
  }
  try { ctx.on('llm/stream', learningStreamHandler) } catch (e) { try { store.appendAudit({ type: 'learning_stream_register_error', error: String(e?.message || e).slice(0, 160) }) } catch {} }

  return { start, stop, tick, runTrigger, runAllNow, runManual, runMaintenanceNow, startLearning, confirmEvent, executeAction, ingest, deliverToSession, deliverOwnerBacklog, trackDispatchTasks, llm, sync, experience, buildDigestText, ensureOwnerSession: ownerLifecycle.ensureOwnerSession, dossierStemOfTask, dossierPending, flushSuggestionNotifications, getRunning: () => running, getLastTickAt: () => lastTickAt, proactive, runSessionDiscoveryNow, watchScheduleReport, watchScheduleNotice, execHealthNow, deliverInsightOutcome }
}
