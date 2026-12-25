// 大总管 event engine: scheduler → sources → gate → decision → action → audit.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hashId, scanSchedules, scanOpencodeSessions } from './sources.js'
import { localDateString, onboardingStageOf } from './store.js'
import { createLlm } from './llm.js'
import { createSync } from './sync.js'
import { notifyWindows } from './notify.js'
import { prepareInsight, summarizeSessions, finalizeInsight, AGENT_LABEL, STATUS_LABEL, habitsBrief, syncTasksFromLedger, buildHabitsInjection, rangeDays, collectInsightSessions, parseJsonObjects, insightJobRestartNeeded, freshInsightJobFor, insightSummaryLists } from './insight.js'
import { sanitizeWatch, isWatchDue, watchFrequencyLabel, proposalSim } from './watch.js'
import { meshFetch, meshStatusToTaskStatus, meshResultText } from './mesh.js'
import { opencodeLastReplyText } from './insight.js'
import { createProactive } from './proactive.js'
import { PLAIN_GUIDE, PLAIN_ALL_GUIDE, LEARNING_INTRO_TEXT, learningWaitReply, buildLearningReport } from './plain.js'
import { buildResumeReviewBlock } from './resume.js'
import { sweepTaskRuntime, workItemsDue, buildRuntimeWorkBlock, markWorkDispatched } from './task-runtime.js'
import { inspectNightlyReconcile, beginNightlyReconcile, failNightlyReconcile, timeoutNightlyReconcile, buildNightlyReconcilePrompt, requestNightlyReconcile, peekRestoreReconcileMarker, markRestoreReconcileMarkerConsumed, collectMissingTaskCandidates, pendingMissingReviews } from './nightly-reconcile.js'
import { shouldAutoRequestOwnerRollover, requestOwnerSessionRollover, ownerPressureRatio, ownerSessionBusy, OWNER_ROLLOVER_WAIT_MAX_MS, OWNER_ROLLOVER_STATUS, OWNER_ACTIVATION_KIND, OWNER_ACTIVATION_PHASE, startOwnerActivation, markOwnerActivationPhase, abandonOwnerActivation, finalizeOwnerActivation, clearOwnerRolloverRequest, recordOwnerRolloverOutcome, clearOwnerRolloverPatrol } from './owner-rollover.js'
import { readOwnerDialogue, buildOralClueExtractionPrompt, parseOralClues, fallbackOralClues } from './owner-dialogue.js'
import { ownerWelcomeText, buildOwnerRolloverBootstrap, buildWorkspaceRepairNote } from './owner-bootstrap.js'

// 新结果每轮最多发 max 条，溢出留在 pendingResults 下一轮（纯函数便于回归测试）
export function batchNewResults(results, max = 5) {
  const arr = Array.isArray(results) ? results : []
  const cap = Math.max(1, Math.min(20, Number(max) || 5))
  return { batch: arr.slice(0, cap), remaining: Math.max(0, arr.length - cap) }
}

export function createEngine({ ctx, store, log = () => {}, backup = null }) {
  const llm = createLlm(ctx, store)
  const sync = createSync({ store })
  const proactive = createProactive({ store, llm })
  const get = (name) => { try { return ctx.get(name) } catch { return undefined } }
  let running = false
  let tickTimer = null
  let bootTimer = null
  let lastTickAt = 0

  // ── actions ──────────────────────────────────────────────────────────────
  function eventText(ev) {
    return `${ev.title}${ev.summary ? `\n${ev.summary}` : ''}${ev.url ? `\n${ev.url}` : ''}\n（来自大总管 · ${ev.source || ''}）`
  }

  // 只等「消息被会话收下（入队）」这一步，不等大总管把活干完；默认给 60s 留足冷会话恢复时间
  function deliverTimeoutMs() {
    const n = Number(process.env.DAZONGGUAN_DELIVER_TIMEOUT_MS)
    return Number.isFinite(n) && n > 0 ? n : 60000
  }

  async function deliverToSession(sessionId, text) {
    const sc = get('sessionController')
    if (!sessionId) throw new Error('未配置投递会话 sessionId')
    const content = [{ type: 'text', text }]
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
    const norm = (x) => String(x || '').replace(/[\\/]+$/, '').toLowerCase()
    const want = String(settings?.channels?.newSessionCwd || '').trim()
    if (want) {
      const hit = list.find((w) => norm(w.path) === norm(want))
      if (hit) return hit
      try {
        if (wr?.create && fs.existsSync(want) && fs.statSync(want).isDirectory()) {
          const created = await wr.create(want, path.basename(String(want).replace(/[\\/]+$/, '')) || '工作区')
          if (created?.id) { store.appendAudit({ type: 'owner_workspace_created', workspaceId: created.id, path: created.path || want, title: created.title || '' }); return created }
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
    if (want) { const hit = list.find((w) => norm(w.path) === norm(want)); if (hit) return hit }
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
      await ws.attachSession(sid) // 工作区要求会话 header.cwd == workspace.path（新建时同 cwd 才能挂）
      store.appendAudit({ type: 'owner_session_workspace', sessionId: sid, workspaceId: ws.id, workspace: ws.title || '', path: ws.path || '' })
      return ws
    } catch (e) { store.appendAudit({ type: 'owner_session_attach_error', sessionId: sid, error: String(e?.message || e).slice(0, 220) }); return null }
  }

  // 把收件箱/待确认的积压事件投给（新建/轮换后的）大总管会话（best-effort；已投过的不重复）
  // 每批最多 30 条、最多 5 批（150 条）；原来只投最旧 30 条，超出部分永远没人管
  function noteOwnerBacklogFailure(sid, error, now = Date.now()) {
    try {
      const st = store.loadState()
      const prev = st.ownerBacklogFailure && st.ownerBacklogFailure.sessionId === sid ? st.ownerBacklogFailure : null
      const attempts = (Number(prev?.attempts) || 0) + 1
      const lastAuditAt = Number(prev?.lastAuditAt) || 0
      const audit = attempts === 1 || now - lastAuditAt >= 10 * 60000
      st.ownerBacklogFailure = { sessionId: sid, attempts, lastError: String(error?.message || error || '未知错误').slice(0, 240), lastAt: now, lastAuditAt: audit ? now : lastAuditAt }
      store.saveState(st)
      if (audit) store.appendAudit({ type: 'owner_backlog_delivery_failed', sessionId: sid, attempts, error: st.ownerBacklogFailure.lastError })
    } catch { /* observability must not break delivery */ }
  }

  async function deliverOwnerBacklog(sid, now = Date.now()) {
    let total = 0
    let failed = false
    for (let round = 0; round < 5; round++) {
      const backlog = store.loadEvents().filter((e) => (e.status === 'new' || e.status === 'awaiting_confirm') && e.delivered !== true)
      if (!backlog.length) break
      const recent = backlog.slice(-30) // events 最新在前 → 末尾是最早的未投事件，先投旧货
      try {
        const snap = {}
        await deliverToSession(sid, buildSessionMessage(recent, now, snap))
        commitTaskBoardReport(snap)
        for (const ev of recent) store.updateEvent(ev.id, { delivered: true, delivery: 'session' })
        total += recent.length
      } catch (e) {
        failed = true
        noteOwnerBacklogFailure(sid, e, now)
        break // 投递失败不标记，下次轮换/首次建会话时重试
      }
      if (recent.length < 30) break
    }
    if (!failed) {
      try { const st = store.loadState(); if (st.ownerBacklogFailure) { delete st.ownerBacklogFailure; store.saveState(st) } } catch { /* best effort */ }
    }
    if (total) store.appendAudit({ type: 'owner_backlog_delivered', sessionId: sid, count: total })
    return total
  }

  // ── owner session lifecycle ──────────────────────────────────────────────
  // 首次上线、旧工作区修复、上下文换会话共用这一套：创建候选 → 投递提示 → 切 owner → 归档旧/积压。

  function queueOwnerForArchival(sid, reason = '') {
    const id = String(sid || '').trim()
    if (!id) return false
    const current = String(store.loadSettings().channels?.sessionId || '')
    if (id === current) return false // 绝不归档当前 owner
    const st = store.loadState()
    const q = Array.isArray(st.pendingOwnerCleanup) ? st.pendingOwnerCleanup : []
    if (q.includes(id)) return false
    st.pendingOwnerCleanup = [...q, id]
    store.saveState(st)
    store.appendAudit({ type: 'owner_session_archive_queued', sessionId: id, reason: reason || 'cleanup' })
    return true
  }

  async function processOwnerArchiveQueue(limit = 20) {
    const initial = store.loadState()
    const queue = Array.isArray(initial.pendingOwnerCleanup) ? initial.pendingOwnerCleanup.filter((x) => typeof x === 'string' && x.trim()) : []
    if (!queue.length) {
      if (initial.ownerArchiveFailures && Object.keys(initial.ownerArchiveFailures).length) {
        const st = store.loadState(); delete st.ownerArchiveFailures; store.saveState(st)
      }
      return []
    }
    const wr = get('workspaceRegistry')
    if (typeof wr?.archiveSession !== 'function') return []
    const current = String(store.loadSettings().channels?.sessionId || '')
    const done = []
    const failures = {}
    const now = Date.now()
    for (const id of queue.slice(0, Math.max(1, Number(limit) || 20))) {
      if (!id || id === current) continue
      try { await wr.archiveSession(id); done.push(id) } catch (e) { failures[id] = e }
    }
    const remove = new Set(done)
    if (queue.includes(current)) remove.add(current) // 当前 owner 被误入队时直接摘掉，不归档
    const st = store.loadState()
    const prevFailures = st.ownerArchiveFailures && typeof st.ownerArchiveFailures === 'object' ? st.ownerArchiveFailures : {}
    const nextFailures = { ...prevFailures }
    let changed = false
    if (remove.size) {
      st.pendingOwnerCleanup = (Array.isArray(st.pendingOwnerCleanup) ? st.pendingOwnerCleanup : []).filter((id) => !remove.has(id))
      changed = true
      for (const id of remove) if (id in nextFailures) delete nextFailures[id]
    }
    const audits = []
    for (const [id, e] of Object.entries(failures)) {
      const old = prevFailures[id] || {}
      const attempts = (Number(old.attempts) || 0) + 1
      const shouldAudit = attempts === 1 || now - (Number(old.lastAuditAt) || 0) >= 10 * 60000
      nextFailures[id] = { attempts, lastError: String(e?.message || e || '未知错误').slice(0, 240), lastAt: now, lastAuditAt: shouldAudit ? now : (Number(old.lastAuditAt) || 0) }
      changed = true
      if (shouldAudit) audits.push({ type: 'owner_session_archive_failed', sessionId: id, attempts, error: nextFailures[id].lastError })
    }
    if (changed) { st.ownerArchiveFailures = nextFailures; store.saveState(st) }
    if (done.length) store.appendAudit({ type: 'owner_sessions_archived', ids: done })
    for (const a of audits) store.appendAudit(a)
    return done
  }

  async function discardOwnerSessionCandidate(sid) {
    if (!sid) return
    queueOwnerForArchival(sid, 'failed_candidate')
    await processOwnerArchiveQueue()
  }

  async function createOwnerSessionCandidate(settings = store.loadSettings(), { strictTitle = false } = {}) {
    const sc = get('sessionController')
    if (!sc?.create || !sc?.prompt) throw new Error('sessionController 不可用')
    let sid = ''
    try {
      const ws = await resolveOwnerWorkspace(settings)
      const cwd = ws?.path || settings.channels?.newSessionCwd || os.homedir()
      const created = ws?.id ? await sc.create({ workspaceId: ws.id }) : await sc.create({ cwd })
      sid = created?.sessionId
      if (!sid) throw new Error('创建会话失败')
      if (strictTitle) {
        if (typeof sc.rename !== 'function') throw new Error('会话服务不支持重命名，无法确认新会话标识')
        await sc.rename({ sessionId: sid, title: '大总管' })
      } else {
        try { if (sc.rename) await sc.rename({ sessionId: sid, title: '大总管' }) } catch { /* 兼容旧服务 */ }
      }
      if (ws?.attachSession && !(ws.sessionIds || []).includes(sid)) {
        try { await ws.attachSession(sid) } catch { /* create(workspaceId) 通常已归组 */ }
      }
      return { sid, ws }
    } catch (e) { if (sid) e.createdSessionId = sid; throw e }
  }

  // 所有接管统一顺序：先让新会话收下上岗提示，成功后才切 settings；中间崩溃时旧 owner/空 settings 仍有效，候选由恢复流程清理。
  async function adoptOwnerSessionCandidate({ candidate, prompt, oldSid = '', archiveOld = false, now = Date.now(), afterSwitched = null } = {}) {
    const target = candidate?.sid
    if (!target) throw new Error('候选会话为空')
    const sc = get('sessionController')
    if (!sc?.prompt) throw new Error('sessionController 不可用')
    await deliverToSession(target, prompt)
    let switched = false
    try {
      store.saveSettings({ channels: { sessionId: target } })
      switched = true
      if (typeof afterSwitched === 'function') await afterSwitched(candidate, oldSid)
    } catch (e) {
      if (switched) { try { if (store.loadSettings().channels?.sessionId === target) store.saveSettings({ channels: { sessionId: oldSid } }) } catch { /* best effort */ } }
      throw e
    }
    if (archiveOld && oldSid && oldSid !== target) {
      queueOwnerForArchival(oldSid, 'superseded_owner')
      await processOwnerArchiveQueue()
    }
    try { await deliverOwnerBacklog(target, now) } catch { /* best effort; backlog stays delivered flags */ }
    return target
  }

  // 旧会话因 cwd 落在未分组时的工作区修复：与换会话共用建会话/接管原语，只是提示词和状态不同。
  async function rotateOwnerSessionToWorkspace(oldSid, settings) {
    const sc = get('sessionController')
    if (!sc?.create || !sc?.prompt) return ''
    const now = Date.now()
    const trySt = store.loadState()
    if (trySt.ownerRotateTryAt && now - Number(trySt.ownerRotateTryAt) < 10 * 60000) return ''
    trySt.ownerRotateTryAt = now
    store.saveState(trySt)
    let candidate = null; let activation = null
    try {
      candidate = await createOwnerSessionCandidate(settings, { strictTitle: false })
      const ws = candidate.ws || await resolveOwnerWorkspace(settings)
      activation = startOwnerActivation(store, { kind: OWNER_ACTIVATION_KIND.WORKSPACE_REPAIR, fromSessionId: oldSid, candidateSessionId: candidate.sid, reason: 'workspace_repair', workspaceId: ws?.id || '', workspace: ws?.title || '', path: ws?.path || '', now })
      if (!activation) throw new Error('已有进行中的大总管接管事务')
      const switching = markOwnerActivationPhase(store, { id: activation.id, phase: OWNER_ACTIVATION_PHASE.SWITCHING, now })
      if (!switching) throw new Error('大总管接管事务阶段写入失败')
      await adoptOwnerSessionCandidate({ candidate, prompt: ownerWelcomeText(buildWorkspaceRepairNote(oldSid, ws)), oldSid, archiveOld: true, now, afterSwitched: async () => { finalizeOwnerActivation(store, { activation: switching, now }) } })
      return candidate.sid
    } catch (e) {
      await discardOwnerSessionCandidate(candidate?.sid || e?.createdSessionId)
      if (activation) abandonOwnerActivation(store, { id: activation.id, reason: 'workspace_repair_failed' })
      store.appendAudit({ type: 'owner_session_rotate_error', error: String(e?.message || e).slice(0, 200) })
      return ''
    }
  }

  async function ownerRolloverAvailability(oldSid) {
    const sc = get('sessionController')
    if (!sc?.create || !sc?.prompt || typeof sc.state !== 'function') return { fatal: '当前没有可用的会话服务' }
    let state
    try { state = await sc.state({ sessionId: oldSid }, AbortSignal.timeout(5000)) } catch (e) { return { waiting: true, error: '暂时读不到旧会话状态：' + String(e?.message || e).slice(0, 120) } }
    if (!state) return { waiting: true, error: '旧会话状态为空' }
    if (ownerSessionBusy(state)) return { waiting: true }
    try { if (backup && typeof backup.getStatus === 'function' && backup.getStatus(store.loadSettings())?.running) return { waiting: true, backupRunning: true } } catch { /* 备份状态不可读时不阻塞换会话 */ }
    return { ok: true }
  }

  async function prepareOwnerHandoff(oldSid) {
    let clues = []; let mode = 'none'
    try {
      const dialogue = readOwnerDialogue(oldSid)
      if (dialogue.messages.some((m) => m.role === 'user')) {
        try {
          const prompt = buildOralClueExtractionPrompt({
            dialogue: dialogue.messages,
            tasks: store.loadTasks(),
            habits: store.loadHabits()?.habits || [],
            watches: store.loadWatches()?.items || [],
          })
          const res = await llm.complete(prompt, { system: '你是严谨的中文交接整理员，只输出 JSON；不把猜测写成事实，不转述凭据。', maxTokens: 1200, timeoutMs: 30000 })
          const parsed = parseOralClues(res?.text || '', { maxItems: 8 })
          if (parsed.length) { clues = parsed; mode = 'extracted' }
          else if (/["']?items["']?\s*:\s*\[\s*\]/.test(res?.text || '')) { clues = []; mode = 'extracted-none' }
          else { clues = fallbackOralClues(dialogue.messages, { maxItems: 5 }); mode = clues.length ? 'fallback' : 'none' }
        } catch (e) {
          clues = fallbackOralClues(dialogue.messages, { maxItems: 5 })
          mode = clues.length ? 'fallback' : 'none'
          store.appendAudit({ type: 'owner_session_oral_extract_failed', error: String(e?.message || e).slice(0, 180), fallbackCount: clues.length })
        }
      }
    } catch (e) { store.appendAudit({ type: 'owner_session_dialogue_read_failed', error: String(e?.message || e).slice(0, 180) }) }
    return { clues, mode }
  }

  // 进程重启/中断恢复：所有接管（首次创建/工作区修复/换会话）统一按持久化 activation 处理。
  async function recoverOwnerSessionActivation() {
    const act = store.loadState().ownerSessionActivation
    if (!act) return { handled: false }
    const candidate = String(act.candidateSessionId || '')
    const current = String(store.loadSettings().channels?.sessionId || '')
    if (candidate && current === candidate) {
      finalizeOwnerActivation(store, { activation: act, recovered: true })
      await processOwnerArchiveQueue()
      try { await deliverOwnerBacklog(candidate, Date.now()) } catch { /* best effort */ }
      return { handled: true, recovered: true, kind: act.kind, to: candidate }
    }
    if (candidate && candidate !== current) await discardOwnerSessionCandidate(candidate)
    abandonOwnerActivation(store, { id: act.id, resetRetry: true, reason: 'recovered_cleanup' })
    store.appendAudit({ type: 'owner_session_activation_recovered_cleanup', kind: act.kind, candidate: act.candidateSessionId || '', from: act.fromSessionId || '' })
    return { handled: true, cleaned: true, kind: act.kind, candidate }
  }

  async function tryRequestedOwnerSessionRollover() {
    const request = store.loadState().ownerSessionRotation
    if (!request || request.status !== OWNER_ROLLOVER_STATUS.REQUESTED) return { skipped: true }
    if (store.loadState().ownerSessionActivation) return { waiting: true }
    if (Number(request.requestedAt) && Date.now() - Number(request.requestedAt) > OWNER_ROLLOVER_WAIT_MAX_MS) {
      const msg = '旧会话超过15分钟仍未空闲（可能在长任务或等待输入），本次换会话暂缓；旧会话继续用，下次上下文压力仍高时可自动再试，老板也可随时手动要求。'
      recordOwnerRolloverOutcome(store, { request, status: OWNER_ROLLOVER_STATUS.EXPIRED, error: msg })
      return { ok: false, expired: true, error: msg }
    }
    const current = store.loadSettings()
    const oldSid = String(current.channels?.sessionId || '')
    if (!oldSid) {
      const msg = '当前没有大总管会话'
      recordOwnerRolloverOutcome(store, { request, status: OWNER_ROLLOVER_STATUS.FAILED, error: msg })
      return { ok: false, error: msg }
    }
    if (request.fromSessionId && request.fromSessionId !== oldSid) {
      clearOwnerRolloverRequest(store, { requestedAt: request.requestedAt })
      store.appendAudit({ type: 'owner_session_rollover_stale', fromRequest: request.fromSessionId, current: oldSid })
      return { skipped: true, stale: true }
    }
    const first = await ownerRolloverAvailability(oldSid)
    if (first.fatal) { recordOwnerRolloverOutcome(store, { request, status: OWNER_ROLLOVER_STATUS.FAILED, error: first.fatal }); return { ok: false, error: first.fatal } }
    if (first.waiting) return first
    const handoff = await prepareOwnerHandoff(oldSid)
    if (String(store.loadSettings().channels?.sessionId || '') !== oldSid) return { skipped: true, stale: true }
    const after = await ownerRolloverAvailability(oldSid)
    if (after.fatal) { recordOwnerRolloverOutcome(store, { request, status: OWNER_ROLLOVER_STATUS.FAILED, error: after.fatal }); return { ok: false, error: after.fatal } }
    if (after.waiting) return after
    let candidate = null; let activation = null
    try { candidate = await createOwnerSessionCandidate(current, { strictTitle: true }) } catch (e) {
      await discardOwnerSessionCandidate(e?.createdSessionId || '')
      recordOwnerRolloverOutcome(store, { request, status: OWNER_ROLLOVER_STATUS.FAILED, error: e, attemptedSessionId: e?.createdSessionId || '' })
      return { ok: false, error: String(e?.message || e) }
    }
    activation = startOwnerActivation(store, { kind: OWNER_ACTIVATION_KIND.ROLLOVER, fromSessionId: oldSid, candidateSessionId: candidate.sid, requestedAt: request.requestedAt, reason: request.reason || 'manual', ratio: request.ratio || 0, workspaceId: candidate.ws?.id || '', workspace: candidate.ws?.title || '', path: candidate.ws?.path || '', now: Date.now() })
    if (!activation) { await discardOwnerSessionCandidate(candidate.sid); return { skipped: true, stale: true } }
    if (String(store.loadSettings().channels?.sessionId || '') !== oldSid) { await discardOwnerSessionCandidate(candidate.sid); abandonOwnerActivation(store, { id: activation.id, reason: 'stale_owner' }); return { skipped: true, stale: true } }
    const finalCheck = await ownerRolloverAvailability(oldSid)
    if (finalCheck.fatal) {
      await discardOwnerSessionCandidate(candidate.sid)
      recordOwnerRolloverOutcome(store, { request, status: OWNER_ROLLOVER_STATUS.FAILED, error: finalCheck.fatal, attemptedSessionId: candidate.sid })
      return { ok: false, error: finalCheck.fatal }
    }
    if (finalCheck.waiting) { await discardOwnerSessionCandidate(candidate.sid); abandonOwnerActivation(store, { id: activation.id, reason: 'owner_busy_final_check' }); return finalCheck }
    const switching = markOwnerActivationPhase(store, { id: activation.id, phase: OWNER_ACTIVATION_PHASE.SWITCHING, oralClueCount: handoff.clues.length, oralClueMode: handoff.mode, now: Date.now() })
    if (!switching) { await discardOwnerSessionCandidate(candidate.sid); abandonOwnerActivation(store, { id: activation.id, reason: 'phase_write_failed' }); return { skipped: true, stale: true } }
    try {
      await adoptOwnerSessionCandidate({
        candidate,
        prompt: buildOwnerRolloverBootstrap(oldSid, request.reason, handoff.clues),
        oldSid,
        archiveOld: true,
        now: Date.now(),
        afterSwitched: async () => { finalizeOwnerActivation(store, { activation: switching, now: Date.now() }) },
      })
    } catch (e) {
      await discardOwnerSessionCandidate(candidate.sid)
      const cur = store.loadState().ownerSessionRotation
      if (cur && cur.status === OWNER_ROLLOVER_STATUS.REQUESTED) recordOwnerRolloverOutcome(store, { request: cur, status: OWNER_ROLLOVER_STATUS.FAILED, error: e, attemptedSessionId: candidate.sid })
      else abandonOwnerActivation(store, { id: activation.id, reason: 'rollover_failed' })
      return { ok: false, error: String(e?.message || e) }
    }
    return { ok: true, from: oldSid, to: candidate.sid }
  }
  async function createSessionAndPrompt(text, title) {
    const sc = get('sessionController')
    if (!sc?.create || !sc?.prompt) throw new Error('sessionController 不可用')
    const settings = store.loadSettings()
    const ws = await resolveOwnerWorkspace(settings)
    const cwd = ws?.path || settings.channels.newSessionCwd || os.homedir()
    // session.create 只接受 workspaceId 或 cwd 二选一（不能同时传）：有工作区时用 workspaceId，cwd 由工作区 path 决定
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
  function dossierPending(ledger) {
    const tasks = store.loadTasks().filter((x) => !x.archived)
    const doss = store.loadDossiers()
    const out = []
    const seen = new Set()
    for (const it of ledger.items || []) {
      const t = tasks.find((x) => x.insightId === it.id)
      if (!t || seen.has(t.id) || t.status === 'paused' || t.status === 'done') continue // 暂停/已完成不催调研、不催补节点
      seen.add(t.id)
      const d = doss[t.id]
      if (!dossierReady(d)) out.push({ task: t, item: it, kind: 'new' })
      else if (d.stem && d.stem !== dossierStemOfItem(it)) out.push({ task: t, item: it, kind: 'update' })
      else if (!t.startedAt || !t.nextAt || !t.nextNode) out.push({ task: t, item: it, kind: 'time' })
    }
    const seenTask = new Set(out.map((x) => x.task.id))
    for (const tk of tasks) {
      if (tk.source === 'watch-check' || seenTask.has(tk.id) || tk.status === 'paused' || tk.status === 'done') continue // 关注查看是轻量任务：不建/不催档案，也不进台账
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
  function taskBoardSnapshot(now = Date.now(), out = null) {
    const tasks = store.loadTasks().filter((x) => !x.archived)
    const b = taskBoardBuckets(tasks)
    const st = store.loadState()
    const prev = st.lastTaskReport || {}
    const markOf = (x) => { const pr = prev[x.id]; if (pr === undefined) return '🆕'; return pr === taskReportStamp(x) ? '⏸' : '🔄' }
    const recentDone = b.done.filter((x) => !x.updatedAt || now - Number(x.updatedAt) < 7 * 86400000).sort((x, y) => (Number(y.updatedAt) || 0) - (Number(x.updatedAt) || 0))
    const agOf = (x) => { const a = String(x.agent || '').trim(); return a ? ` [${a}]` : ' [未标注]' }
    const doss = store.loadDossiers()
    const dsOf = (x) => (dossierReady(doss[x.id]) ? ' [有档案]' : ' [未建档]')
    const when = (ms) => (ms ? new Date(Number(ms)).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '-')
    const parseStartMs = (s) => { const m = String(s || '').match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/); if (!m) return 0; return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0)).getTime() }
    const durText = (ms) => { const mins = Math.floor(Math.max(0, ms) / 60000); if (mins < 1) return '不到 1 分钟'; const h = Math.floor(mins / 60), m = mins % 60; const d = Math.floor(h / 24), hh = h % 24; if (d >= 1) return `${d} 天${hh ? ' ' + hh + ' 小时' : ''}`; if (h >= 1) return `${h} 小时${m ? ' ' + m + ' 分' : ''}`; return `${m} 分钟` }
    const elapsedOf = (x) => { const st = parseStartMs(x.startedAt); if (!st) return ''; const end = x.status === 'done' ? Math.max(Number(x.updatedAt) || 0, st) : now; return durText(end - st) }
    const tmOf = (x) => { const el = elapsedOf(x); const parts = []; if (el) parts.push(x.status === 'done' ? '耗时共 ' + el : '耗时已 ' + el); parts.push('起 ' + (x.startedAt || '-')); if (x.nextAt || x.nextNode) parts.push('节点 ' + ((x.nextAt || '') + (x.nextNode ? ' ' + String(x.nextNode).slice(0, 30) : '')).trim()); if (x.due) parts.push('截止 ' + String(x.due).slice(0, 20)); return '〔' + parts.join(' · ') + '〕' }
    const lgNow = store.loadLedger()
    const itemByInsight = new Map((lgNow.items || []).map((i) => [i.id, i]))
    const stallHoursOf = (x) => { if (x.status !== 'doing' || x.source === 'watch-check') return 0; const it = x.insightId ? itemByInsight.get(x.insightId) : null; const last = it ? Number(it.recentAt) || 0 : Number(x.updatedAt) || 0; const h = (now - last) / 3600000; return last && h >= 6 ? Math.floor(h) : 0 }
    const titles = (arr) => arr.map((x) => `${String(x.title || '').slice(0, 60)}${agOf(x)}${dsOf(x)} ${markOf(x)}${x.nextStep ? '｜' + String(x.nextStep).slice(0, 60) : ''}${stallHoursOf(x) ? '｜⏳ 可能停滞 ' + stallHoursOf(x) + ' 小时（无新会话）' : ''}｜${tmOf(x)}`).join('；') || '无'
    const pausedTitles = (arr) => arr.map((x) => `${String(x.title || '').slice(0, 60)}${agOf(x)}${dsOf(x)} ${markOf(x)}｜${x.resumeWhen ? '恢复：' + String(x.resumeWhen).slice(0, 50) : '暂停'}${x.nextStep ? '｜' + String(x.nextStep).slice(0, 40) : ''}｜${tmOf(x)}`).join('；') || '无'
    const problems = b.problem.map((x) => `${String(x.title || '').slice(0, 60)}${agOf(x)}${dsOf(x)} ${markOf(x)}${x.error ? ' — ' + String(x.error).slice(0, 60) : ''}｜${tmOf(x)}`).join('；') || '无'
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
    return `（对比上次汇报：${since} · 🆕新增 🔄有变化 ⏸无变化）\n` + [
      `⏳ 等待你决策（${b.wait.length}）：${titles(b.wait)}`,
      `🏃 在跑（${b.doing.length}）：${titles(b.doing)}`,
      `⏸ 已暂停（${b.paused.length}）：${pausedTitles(b.paused)}`,
      `⚠️ 遇到问题（${b.problem.length}）：${problems}`,
      `✅ 已完成（${recentDone.length}）：${titles(recentDone)}`,
      `📋 待办（${b.todo.length}）：${titles(b.todo)}`,
    ].join('\n')
  }
  const REPORT_GUIDE = [
    PLAIN_GUIDE,
    '',
    '【汇报规范 · 必须遵守（表格版式 + 白话内容）】用「项目管理式报表」输出：总览指标一行 + 按状态分组的 Markdown 表格（DSH 支持 GFM 表格）。每个任务行必须带「时间节点」列（= 已花了多久）。表头和单元格都说人话，专业词当场用括号解释；日志、命令、PID、长错误码放档案，不写进表格。照下面的结构（标题照抄）：',
    '🫡 大总管 · {MM-DD HH:mm} 任务报表',
    '',
    '**总览**　⏳ 等你决定 {n} · 🏃 在跑 {p} · ⏸ 已暂停 {s} · 🔄 本轮有变化 {m} · ✅ 新完成 {k} · 📋 待办 {q} · ⚠️ 异常 {r}',
    '',
    '**⏳ 等你决定（{n}）**',
    '| 任务 | 负责 | 现状 | 要你定 | 时间节点 | 变化 |',
    '| --- | --- | --- | --- | --- | --- |',
    '| {标题} | {agent} | {一句话现状} | {要你看/定什么，A 怎样 B 怎样} | {耗时} | ⏸ / 🔄 / 🆕 |',
    '',
    '**✅ 新完成（{k}）**',
    '| 任务 | 负责 | 完成于 | 结果 |',
    '| --- | --- | --- | --- |',
    '| {标题} | {agent} | {更 HH:mm} | {一句话} |',
    '',
    '**🏃 在跑（{p}）**',
    '| 任务 | 负责 | 最近进展 | 时间节点 | 变化 |',
    '| --- | --- | --- | --- | --- |',
    '| {标题} | {agent} | {一句话 ≤40 字；没变化沿用档案现状} | {耗时} | ⏸ / 🔄 / 🆕 |',
    '',
    '**⏸ 已暂停（{s}）**',
    '| 任务 | 负责 | 等什么 / 恢复条件 | 时间节点 | 变化 |',
    '| --- | --- | --- | --- | --- |',
    '| {标题} | {agent} | {恢复条件或暂停原因一句话，≤30 字} | {耗时} | ⏸ / 🔄 / 🆕 |',
    '',
    '**📋 待办（{q}）**',
    '| 任务 | 负责 | 说明 | 时间节点 | 变化 |',
    '| --- | --- | --- | --- | --- |',
    '| {标题} | {agent} | {一句话} | {耗时} | ⏸ / 🔄 / 🆕 |',
    '',
    '**⚠️ 异常（{r}）**',
    '| 任务 | 负责 | 问题 | 需要 | 时间节点 | 变化 |',
    '| --- | --- | --- | --- | --- | --- |',
    '| {标题} | {agent} | {一句话} | {一句话} | {耗时} | … |',
    '',
    '🗂 详情：插件 → 大总管 → 任务（展开每条看档案：初衷/需求/设计/变动/出处）',
    '',
    '规则：',
    '- 「时间节点」列 = 这个任务/项目**花了多久**：照快照里每条的「耗时已 X」/「耗时共 X」照抄，写「已 3 天 2 小时」（进行中）或「共 25 分钟」（已完成）；快照没耗时就写「—」。**不要**写起始日期、更新时间、下一节点、截止这些（明细在档案里）。',
    '- 若任务缺时间节点（快照显示 - 或待定）：本轮先补（dazongguan_task action=update 填 startedAt/due/nextAt/nextNode，或 dazongguan_dossier write 时带上）再报；不瞎编，没有就写「待定」。',
    '- 不单列「本轮有变化」表（避免和在跑重复）；总览给数量，各表「变化」列标 ⏸/🔄/🆕。',
    '- 「等你决定」只放 waiting/review 且真正等老板拍板/验收的，必须全部列出，每条写清现状 + 要你决定什么 + 选项（A 会怎样 / B 会怎样）+ 时间节点；暂停项不要放这里。',
    '- 「⏸ 已暂停」只列任务看板里 status=paused 的（老板说冻结/条件未达：等硬件、等朋友测试结果等外部条件）：单列一节，不放进在跑/等你决定，不催、不建议行动，只写恢复条件；等恢复条件满足或老板说恢复后再改回在跑/等你决定。',
    '- 任务状态以任务看板为准（大总管/老板用 dazongguan_task update 维护）；不要用洞察 LLM 的判断覆盖任务状态。',
    '- 【派活/推进·续接优先】同一条任务必须回原负责 agent 的原会话续接（dazongguan_dispatch action=sessions 找原 session → send 带 session）；不得因为“是开发类”就改派 opencode 或其他 agent；只有原会话过长/不可用才在原 agent 新建会话，并附任务总结、项目目录、已有文档与进度。新任务才按「用来干什么」选人（详见 action=agents 的任务归口）。',
    '- 在跑里带「⏳ 可能停滞 N 小时」的任务：必须核实并本轮处置——能推进的用 dazongguan_dispatch 派活推进；条件未达的用 dazongguan_task update 改 status=paused 并写 resumeWhen；不值得做的改 done。报表写处置结果，不得照抄为在跑。',
    '- 收到 [大总管 · 新结果] 消息：必须立刻在本会话向老板报告结果（结论先行一句话、标出来源），不得压成“已完成”。',
    '- 「新完成」只写带 🆕/🔄 标记的 ✅ 项；旧完成项不再重列。',
    '- 「在跑」「待办」「异常」全部列出但每行一句话、≤40 字；没变化的最近进展沿用档案现状，不重新核实不贴细节。',
    '- 单元格内不要用竖线 |、不要换行、不要代码块；可带少量关键数字（≤2 个），不写 PID / 日志原文 / 命令 / 长错误码（放任务档案）。',
    '- 某节空就不用写该表（或写「- 无」）；证据不足标「（待核实）」。',
    '- 表格前空一行；每个表格行独占一行，不要把多行表格挤成一行。',
  ].join('\n')

  function reportSuffix(now, snapOut = null) {
    return `【当前任务看板 · 数据快照】\n${taskBoardSnapshot(now, snapOut)}\n\n${REPORT_GUIDE}`
  }
  function commitTaskBoardReport(snap) {
    if (!snap || !snap.stamps) return
    const st = store.loadState()
    st.lastTaskReport = snap.stamps
    st.lastTaskReportAt = snap.at
    store.saveState(st)
  }

  function buildSessionMessage(events, now = Date.now(), snapOut = null) {
    return `[大总管 · 巡检] ${new Date(now).toLocaleString('zh-CN')} 这次发现 ${events.length} 条值得说的事项：\n\n${buildDigestText(events, now)}\n\n${reportSuffix(now, snapOut)}\n\n请用「大总管」的口吻、大白话向老板汇报这次发现（📌 其他要关注 里写这次发现的事项）；不要替老板做决定。`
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
      await deliverToSession(sid, buildSessionMessage(added, now, snap))
      commitTaskBoardReport(snap)
      for (const ev of added) { store.updateEvent(ev.id, { delivered: true, delivery: 'session' }); ev.delivered = true }
      await toastBatch(added, settings, '巡检')
      return true
    } catch (e) {
      store.appendAudit({ type: 'deliver_error', triggerId: trigger.id, error: String(e?.message || e).slice(0, 160) })
      return false
    }
  }

  // Create the long-lived 大总管 session once (first use after install). Every
  // later patrol / event notification is delivered into this same session (A1).
  async function ensureOwnerSession() {
    const settings = store.loadSettings()
    if (settings.channels.sessionId) return settings.channels.sessionId
    if (onboardingStageOf(settings) === 'welcome') return ''
    const sc = get('sessionController')
    if (!sc?.create || !sc?.prompt) return ''
    const st = store.loadState()
    const now = Date.now()
    if (st.ownerSessionTryAt && now - st.ownerSessionTryAt < 10 * 60000) return ''
    st.ownerSessionTryAt = now
    store.saveState(st)
    let candidate = null; let activation = null
    try {
      candidate = await createOwnerSessionCandidate(settings, { strictTitle: false })
      activation = startOwnerActivation(store, { kind: OWNER_ACTIVATION_KIND.FIRST_USE, candidateSessionId: candidate.sid, reason: 'first_use', workspaceId: candidate.ws?.id || '', workspace: candidate.ws?.title || '', path: candidate.ws?.path || '', now })
      if (!activation) throw new Error('已有进行中的大总管接管事务')
      const switching = markOwnerActivationPhase(store, { id: activation.id, phase: OWNER_ACTIVATION_PHASE.SWITCHING, now })
      if (!switching) throw new Error('大总管接管事务阶段写入失败')
      await adoptOwnerSessionCandidate({ candidate, prompt: ownerWelcomeText(), oldSid: '', archiveOld: false, now, afterSwitched: async () => { finalizeOwnerActivation(store, { activation: switching, now }) } })
      return candidate.sid
    } catch (e) {
      await discardOwnerSessionCandidate(candidate?.sid || e?.createdSessionId)
      if (activation) abandonOwnerActivation(store, { id: activation.id, reason: 'first_use_failed' })
      store.appendAudit({ type: 'owner_session_error', error: String(e?.message || e).slice(0, 160) })
      return ''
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
      const list = ledger.items || []
      const pending = dossierPending(ledger)
      // 新结果 → 先让大总管在本会话向老板报告（老板 2026-12-24 确认：在大总管会话里报告）
      const allNewResults = Array.isArray(ledger.newResults) ? ledger.newResults : []
      const { batch: newResults, remaining: overflowResults } = batchNewResults(allNewResults, 5) // 每条消息最多报 5 条，溢出保留在 pendingResults 下一轮继续（防一次灌爆大总管上下文）
      let sentResults = false
      if (newResults.length) {
        if (sid) {
          const rl = [`[大总管 · 新结果] ${new Date(now).toLocaleString('zh-CN')} 了解你时发现 ${newResults.length} 条新产出的结果——请立刻在这个会话里用大白话向老板报告（每条先给一句结论、说清对老板有什么用，标出来源会话；不要只写“已完成”），报告后再更新对应任务档案：`]
          if (overflowResults > 0) rl.push(`（另有 ${overflowResults} 条新结果排在下一轮继续报告）`)
          rl.push('')
          for (const r of newResults) rl.push(`- 《${r.task}》（${r.agent || 'agent'}）：${r.result}${r.sessionTitle ? `（来源会话：${r.sessionTitle}）` : ''}`)
          rl.push('', PLAIN_ALL_GUIDE)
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
        lines.push('', PLAIN_ALL_GUIDE)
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
      lines.push(reportSuffix(now, snap))
      lines.push('')
      lines.push('详细台账见「了解你」页；请按上面的汇报规范，用「大总管」的口吻、大白话和表格向老板汇报这次了解的结果。')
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
            store.saveLedger({ ...latest1, job: { ...(latest1.job || {}), status: 'error', error: '会话摘要失败（LLM 无输出，已重试 3 轮）', updatedAt: Date.now(), failBatches: fails } })
            store.appendAudit({ type: 'insight_job_error', error: 'summary failed after retries' })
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
      try { const lg = store.loadLedger(); store.saveLedger({ ...lg, job: { ...(lg.job || {}), status: 'error', error: String(e?.message || e).slice(0, 160), updatedAt: Date.now() } }) } catch { /* ignore */ }
    } finally {
      insightJobActive = false
    }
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
    const tasks = store.loadTasks().filter((x) => !x.archived)
    const insightByItem = new Map((store.loadLedger().items || []).map((x) => [x.id, x]))
    const hits = []
    for (const tk of tasks) {
      if (!tk || tk.source === 'watch-check' || tk.status === 'done' || tk.status === 'paused') continue // 轻量关注查看不做到期/卡住提醒
      if (tk.due) {
        const due = String(tk.due).trim().slice(0, 10)
        if (/^\d{4}-\d{2}-\d{2}$/.test(due) && due <= day && tk.dueRemindedDate !== day) hits.push({ t: tk, kind: 'due', due })
      }
      const it0 = tk.insightId ? insightByItem.get(tk.insightId) : null
      const last = Number((it0 && it0.recentAt) || tk.updatedAt || tk.createdAt || 0) // 实际会话活动时间优先，避免同步 notes/title 刷新 updatedAt 造成永不卡住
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
      const text = `[大总管 · 任务看板巡检] 有 ${hits.length} 条任务要提醒老板：\n${lines.join('\n')}\n\n${reportSuffix(now, snap)}\n\n请用「大总管」的口吻、大白话向老板汇报并建议下一步（按上面的汇报规范）。`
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
    store.appendAudit({ type: 'trigger_start', triggerId: trigger.id, kind: trigger.kind, manual: !!opts.manual })
    let summary = ''
    try {
      if (trigger.kind === 'task' && trigger.params?.watch === 'board') {
        summary = await runTaskBoardWatch(trigger, settings, now)
      } else if (trigger.kind === 'task') {
        let items
        if (trigger.params?.watch === 'pending') {
          items = await checkPendingSessions()
          try { const oc = await scanOpencodeSessions(); if (oc.ok) items.push(...oc.items); else store.appendAudit({ type: 'opencode_scan_error', error: oc.error }) } catch (e) { store.appendAudit({ type: 'opencode_scan_error', error: String(e?.message || e).slice(0, 120) }) }
        } else {
          items = await checkTrackedSessions()
        }
        const defer = trigger.action === 'A1'
        const added = await ingest(items, trigger, settings, { manual: opts.manual, now, deferAction: defer })
        if (defer) {
          // 只投 status=new 的事件；上次投递失败未标记 delivered 的也合并重试（每批最多 60 条，其余下轮）
          const pendingEvents = store.loadEvents().filter((e) => e && e.triggerId === trigger.id && e.status === 'new' && e.action === 'A1' && e.delivered !== true)
          const byId = new Map()
          for (const e of [...pendingEvents, ...added]) if (e && e.status === 'new' && e.action === 'A1') byId.set(e.id, e)
          const toSend = [...byId.values()].slice(0, 60)
          if (toSend.length) { const ok = await deliverBatch(toSend, trigger, settings, now); if (!ok) summary = `任务巡检：发现 ${added.length} 条；投递失败（下轮重试）` }
        }
        if (!summary) summary = `任务巡检：发现 ${added.length} 条`
      } else if (trigger.kind === 'schedule') {
        // v3：定时「唤醒」大总管会话（心跳 / 晨巡）——由 agent 自己判断这一轮做什么；
        // 插件不再自己抓取邮件/新闻/社交（那些是 agent 的能力）。
        const sid = opts.sessionIdOverride || trigger.params?.sessionId || settings.channels.sessionId
        if (!sid) { summary = '未配置大总管会话，跳过巡查' } else {
          const prompt = trigger.params?.prompt ? `\n${trigger.params.prompt}` : ''
    const reviewTasks = store.loadTasks()
    const missingReviews = pendingMissingReviews(reviewTasks, store.loadLedger(), store.loadDossiers(), store.loadState().reconcileMissing || {})
    const review = buildResumeReviewBlock(reviewTasks, now, missingReviews)
          // 单次最多带 8 张，防大量阻塞单把 prompt 撑爆；余下仍到期，下个 tick urgent 会接着叫醒。
          const runtimeWork = workItemsDue(store, now).slice(0, 8)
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
          const reportSnap = {}
          const fullText = text + watchBlock + `\n\n${reportSuffix(now, reportSnap)}`
          // 停滞提醒：doing 超 6 小时无新会话的任务（老板 2026-12-24 确认阈值 6h；每 6h 最多提醒一次）
          let stallText = ''
          try {
            const stt = store.loadState()
            if (now - (Number(stt.stallRemindedAt) || 0) > 6 * 3600000) {
              const ts = store.loadTasks(); const lg2 = store.loadLedger(); const im = new Map((lg2.items || []).map((x) => [x.id, x]))
              const stalled = ts.filter((x) => !x.archived && x.status === 'doing' && x.source !== 'dispatch' && x.source !== 'watch-check').map((x) => { const it = x.insightId ? im.get(x.insightId) : null; const last = it ? Number(it.recentAt) || 0 : Number(x.updatedAt) || 0; return { t: x, h: last ? (now - last) / 3600000 : 0 } }).filter((x) => x.h >= 6)
              if (stalled.length) {
                stallText = '\n\n⏳ 停滞提醒（老板要求：doing 超 6 小时无新会话必须核实）：' + stalled.map((x) => '\n- ' + x.t.title + '（' + Math.floor(x.h) + ' 小时无新进展；当前下一步：' + String(x.t.nextStep || '').slice(0, 60) + '）').join('') + '\n请逐条核实：能推进的必须回原负责 agent 的原会话续接（先 dazongguan_dispatch action=agents 看「任务归口」拿原会话 id，再 send 带 session；不得改派别的 agent；原会话过长才在原 agent 新建会话并附任务总结/目录/已有文档）；条件未达/等外部结果的用 dazongguan_task update 改 status=paused 并写 resumeWhen（恢复条件）；不值得做的改 done。并在本轮报表里向老板说明处置。'
              }
            }
          } catch { /* ignore */ }
          let delivered = false
          try {
            await deliverToSession(sid, fullText + stallText + '\n\n' + review.text + (runtimeBlock ? '\n\n' + runtimeBlock : ''))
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
            store.appendAudit({ type: 'resume_review_dispatched', at: now, paused: review.paused, waiting: review.waiting, todo: review.todo, pausedIds: review.pausedIds, waitingIds: review.waitingIds, todoIds: review.todoIds })
            if (runtimeWork.length) {
              try {
                const marked = markWorkDispatched(store, runtimeWork.map((x) => x.id), now)
                store.appendAudit({ type: 'runtime_work_dispatched', count: marked, ids: runtimeWork.map((x) => x.id) })
              } catch (e) { store.appendAudit({ type: 'post_delivery_error', stage: 'mark_runtime_work', triggerId: trigger.id, error: String(e?.message || e).slice(0, 160) }) }
            }
            summary = `已唤醒大总管（${trigger.name}）`
          }
        }
      } else if (trigger.kind === 'session') {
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
    if (now - lastMeshTrackAt < 60000) return { checked: 0 }
    lastMeshTrackAt = now
    // 实时读最新任务并逐条 upsert（不拿旧快照整表覆盖大总管的并发更新）；已完成未通知的留着重试
    // N14：续派回原任务的派活也用 meshTaskId 跟踪；不再只限 source=dispatch（恢复暂停任务时保留原来源/档案）。
    const pending = store.loadTasks().filter((t) => !t.archived && t.meshTaskId && !t.meshMissing && (!t.trackedDone || !t.notified))
    if (!pending.length) return { checked: 0 }
    const finals = []
    let changed = 0
    for (const t of pending) {
      try {
        const mt = await meshFetch('/tasks/' + encodeURIComponent(t.meshTaskId), { timeoutMs: 8000 })
        // 续派回原任务在排队等待 agent 接单时仍算 doing，不把刚恢复的任务打回 todo。
        let mapped = meshStatusToTaskStatus(mt.status)
        if (t.dispatchResumed && !['done', 'error', 'running'].includes(mt.status)) mapped = 'doing'
        const patch = { id: t.id }
        if (t.status !== mapped) patch.status = mapped
        if (t.meshStatus !== mt.status) patch.meshStatus = mt.status
        let resText = meshResultText(mt).slice(0, 800)
        if (!resText && mt.status === 'done' && t.agent === 'opencode' && mt.result && mt.result.sessionId) {
          try { resText = (await opencodeLastReplyText(mt.result.sessionId)).slice(0, 800) } catch { /* ignore */ }
        }
        if (resText && t.resultSummary !== resText) patch.resultSummary = resText
        if (mt.error && t.error !== String(mt.error).slice(0, 300)) patch.error = String(mt.error).slice(0, 300)
        let nextStep = t.nextStep
        if (mt.status === 'running') nextStep = '正在执行（' + t.agent + '）'
        else if (mt.status === 'done') nextStep = ''
        else if (mt.status === 'error') nextStep = '派活失败：' + String(mt.error || '未知错误').slice(0, 120) + '（可在会话里让大总管重试）'
        if (nextStep !== t.nextStep) patch.nextStep = nextStep
        if (mt.status === 'done' || mt.status === 'error') {
          if (!t.notified) finals.push({ ...t, ...patch })
          if (t.trackedDone !== true) patch.trackedDone = true // 通知失败重试时不改已有终态标记，避免每分钟刷新 updatedAt 反复出现 🔄
        }
        if (Object.keys(patch).some((k) => k !== 'id')) { store.upsertTask(patch); changed += 1 }
      } catch (e) {
        const em = String(e?.message || e)
        if (/^mesh 404\b/.test(em)) {
          // 网关重启/清理后旧任务查不到：标记后停止每分钟重试刷日志，让大总管/老板重新派活
          store.upsertTask({ id: t.id, status: 'waiting', error: 'mesh 已找不到这个任务（网关可能重启/清理），请在会话里让大总管重新派活', nextStep: '重新派活或标记完成', meshMissing: true, trackedDone: true })
          store.appendAudit({ type: 'mesh_track_missing', taskId: t.meshTaskId, title: t.title })
        } else store.appendAudit({ type: 'mesh_track_error', taskId: t.meshTaskId, error: em.slice(0, 160) })
      }
    }
    if (finals.length) {
      try {
        const sid = store.loadSettings().channels?.sessionId
        if (!sid) throw new Error('未配置投递会话 sessionId')
        const lines = finals.map((t) => '- [' + (t.status === 'done' ? '完成' : '失败') + '] ' + t.title + '（' + t.agent + ' · ' + t.meshTaskId + '）' + (t.resultSummary ? '：' + t.resultSummary.slice(0, 300) : '') + (t.error ? '：' + t.error.slice(0, 200) : ''))
        const snap = {}
        await deliverToSession(sid, '【大总管派活 · 任务有结果了】\n' + lines.join('\n') + '\n\n' + reportSuffix(now, snap) + '\n\n请在「任务」页确认，并按上面的汇报规范用大白话向老板汇报。')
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
      const text = proactive.suggestionPrompt(items, mode)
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
        const recovered = await recoverOwnerSessionActivation()
        if (recovered?.handled) settings = store.loadSettings()
      } catch (e) { store.appendAudit({ type: 'owner_session_rollover_recover_error', error: String(e?.message || e).slice(0, 180) }) }
      // 备份独立性：ready 常态不因 owner 会话/工作区/盘点准备而延后；仅当确实要开始盘点（03窗口到期/手动/还原标记）时等 finish/超时。
      const readyState = store.loadState()
      const readyNight = inspectNightlyReconcile(readyState, Date.now())
      const restoreMark = peekRestoreReconcileMarker(store.dataDir)
      const backupEligibleNow = readyNight.phase !== 'due' && !(restoreMark && !restoreMark.consumedAt)
      // N17：同一个大总管换新工作会话。请求可能来自大总管工具或上下文压力探测；只在本轮结束、旧会话空闲后执行。
      // 等待旧会话空闲时不往旧会话塞自动消息，但备份独立照常；超过15分钟仍未空闲则取消失败等老板明确重试，避免永久卡住自动化。
      const rotationRequest = readyState.ownerSessionRotation
      if (rotationRequest && rotationRequest.status === 'requested') {
        const rot = await tryRequestedOwnerSessionRollover()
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
      if (!settings.channels.sessionId) { const sid = await ensureOwnerSession(); if (sid) settings = store.loadSettings() }
      if (settings.channels.sessionId) {
        try {
          const wr = get('workspaceRegistry'); const list = wr?.list?.() || []
          const osid = settings.channels.sessionId
          if (list.length && !list.some((w) => (w.sessionIds || []).includes(osid))) {
            // 轮换失败后冷却 10 分钟：连 attach 都不重试，避免每 30s 刷 owner_session_attach_error
            const stCo = store.loadState()
            const cooling = stCo.ownerRotateTryAt && Date.now() - Number(stCo.ownerRotateTryAt) < 10 * 60000
            if (!cooling) {
              const ws = await attachOwnerSessionToWorkspace(osid, settings)
              if (!ws) {
                const nsid = await rotateOwnerSessionToWorkspace(osid, settings)
                if (nsid) { settings = store.loadSettings(); store.appendAudit({ type: 'owner_session_owner_switched', from: osid, to: nsid }) }
              }
            }
          }
        } catch (e) { store.appendAudit({ type: 'owner_session_workspace_error', error: String(e?.message || e).slice(0, 160) }) }
      }
      // 统一清理队列：旧 owner 与失败空白候选都只通过 pendingOwnerCleanup 归档，失败留队下轮重试。
      try { await processOwnerArchiveQueue() } catch (e) { store.appendAudit({ type: 'owner_session_archive_error', error: String(e?.message || e).slice(0, 180) }) }
      const state = store.loadState()
      const now = Date.now()
      // N16：每晚 03:00–03:59 首次到期 → 发任务状态盘点指令并进入冻结；成功后本轮不跑探针/巡检/备份，等 dazongguan_reconcile finish 后才恢复。
      const night = inspectNightlyReconcile(state, now)
      if (night.phase === 'expired') timeoutNightlyReconcile(store, now)
      else if (night.phase === 'due') {
        const sid = settings.channels?.sessionId
        if (sid) {
          const runRec = beginNightlyReconcile(store, now, night.date)
          try {
            const promptTasks = store.loadTasks()
            const stN = store.loadState()
            const missingCandidates = collectMissingTaskCandidates(promptTasks, store.loadLedger(), store.loadDossiers(), stN.reconcileMissing || {})
            await deliverToSession(sid, buildNightlyReconcilePrompt(promptTasks, now, { missingCandidates, runId: runRec.runId }) + '\n\n' + reportSuffix(now, {}))
            store.appendAudit({ type: 'nightly_reconcile_dispatched', date: night.date, taskCount: promptTasks.filter((t) => t && !t.archived).length, missingCandidateCount: missingCandidates.length, ...(night.rec?.requestedBy ? { requestedBy: night.rec.requestedBy } : {}) })
            // 新会话的首轮立即巡检如果正好赶在夜间盘点/还原触发时点，盘点提示本身就是更完整的巡检：成功收下后消费标志并审计。
            if (store.loadState().ownerRolloverPatrolPending?.sessionId === sid) {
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
      let rolloverPatrol = store.loadState().ownerRolloverPatrolPending || null
      if (rolloverPatrol && rolloverPatrol.sessionId !== settings.channels.sessionId) {
        clearOwnerRolloverPatrol(store)
        store.appendAudit({ type: 'owner_session_rollover_check_skipped', reason: 'owner_changed' })
        rolloverPatrol = null
      } else if (rolloverPatrol && !list.some((t) => t.id === 'E2')) {
        clearOwnerRolloverPatrol(store)
        store.appendAudit({ type: 'owner_session_rollover_check_skipped', reason: 'E2_disabled' })
        rolloverPatrol = null
      }
      // N15：确定性任务运行时先做探针与完成验收（不调 LLM）；有到期工作单时，本轮 E2 不等整点、立即强制唤醒。
      // 工作单靠 E2 唤醒大总管执行；E2 被停用时不能把任务改成 doing 后无人派活，整个运行时随 E2 一起停。
      let runtimeStats = null
      try { if (list.some((t) => t.id === 'E2')) runtimeStats = await sweepTaskRuntime(store, now) }
      catch (e) { store.appendAudit({ type: 'runtime_error', error: String(e?.message || e).slice(0, 180) }) }
      if (runtimeStats && Object.values(runtimeStats).some((n) => Number(n) > 0)) store.appendAudit({ type: 'runtime_tick', ...runtimeStats })
      try { if (store.loadLedger().job?.status === 'running' && !insightJobActive) void insightJobLoop() } catch { /* ignore */ }
      let ran = 0
      for (const t of list) {
        const urgentRuntime = t.id === 'E2' && workItemsDue(store, now).length > 0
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
      try { await trackDispatchTasks(now) } catch (e) { store.appendAudit({ type: 'mesh_track_error', error: String(e?.message || e).slice(0, 160) }) }
      // 找「值得做」：默认每天一次（settings.discovery.hours），后台跑；发现后按 mode 立即通知（默认只先提一嘴，可配主动调研/主动做）
      try {
        void (async () => {
          try { await proactive.maybeRunDiscovery(now) } catch (e) { store.appendAudit({ type: 'discovery_error', error: String(e?.message || e).slice(0, 160) }) }
          try { await flushSuggestionNotifications(Date.now()) } catch (e) { store.appendAudit({ type: 'suggestion_flush_error', error: String(e?.message || e).slice(0, 160) }) }
        })()
      } catch { /* ignore */ }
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
    tickTimer = setInterval(() => { void tick() }, 30000)
    bootTimer = setTimeout(() => { void tick() }, 15000)
  }
  function stop() {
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
    let habits = ''
    try { habits = buildHabitsInjection(store.loadLedger(), store.loadHabits()) } catch { habits = '' }
    // 每步都注入：直接对话（不经过插件巡检/汇报提示）也必须遵守同一份说人话规范
    return [PLAIN_ALL_GUIDE, habits].filter(Boolean).join('\n\n')
  }
  async function habitInjectionPreStep(payload, next) {
    const decision = await next()
    try {
      const sid = payload?.agent?.session?.id
      const conf = store.loadSettings()
      const owner = conf.channels?.sessionId
      const stateNow = store.loadState()
      const activation = stateNow.ownerSessionActivation
      const isOwner = !!sid && sid === owner
      // 所有接管都先让候选收下提示、成功后再切 settings：候选在 activation.phase=switching 期间也必须有资格拿到习惯注入。
      const isIncomingCandidate = !!sid && activation?.phase === OWNER_ACTIVATION_PHASE.SWITCHING && activation.candidateSessionId === sid
      if (!sid || (!isOwner && !isIncomingCandidate)) return decision
      if (onboardingStageOf(conf) !== 'ready') return decision
      if (isOwner && conf.enabled) {
        try {
          const sample = get('tokenMeter')?.contextPressure?.(payload.agent.session)
          if (shouldAutoRequestOwnerRollover(stateNow, sample, Date.now())) {
            requestOwnerSessionRollover(store, { reason: 'context_pressure', ratio: ownerPressureRatio(sample), fromSessionId: sid, requestedBy: 'context_pressure' })
          }
        } catch { /* 压力服务不可用不影响正常回复；仍可手动换会话 */ }
      }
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

  // 首次「了解你」时大总管会话的任何对话都用固定回执（llm/stream 直接短路，不调用模型）；
  // 报告请求用随机 nonce 对应 state.learningReportPending，由引擎给出含表格的了解报告并在完成后自动解锁。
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

  return { start, stop, tick, runTrigger, runAllNow, runManual, startLearning, confirmEvent, executeAction, ingest, deliverToSession, deliverOwnerBacklog, trackDispatchTasks, llm, sync, buildDigestText, ensureOwnerSession, dossierStemOfTask, dossierPending, flushSuggestionNotifications, getRunning: () => running, getLastTickAt: () => lastTickAt, proactive }
}
