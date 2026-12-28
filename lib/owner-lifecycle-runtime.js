// 大总管 owner 生命周期运行时：建候选、先投后切、恢复、换会话/工作区修复/首次创建。
// 只通过 owner-lifecycle-state.js 读写 owner 状态；投递/积压/工作区等宿主能力由 engine 注入。
import os from 'node:os'
import { onboardingStageOf } from './store.js'
import {
  OWNER_ROLLOVER_WAIT_MAX_MS, OWNER_ROLLOVER_STATUS, OWNER_ACTIVATION_KIND, OWNER_ACTIVATION_PHASE, OWNER_RETRY_KIND,
  ownerSessionBusy, getOwnerActivation, getOwnerRotation, getOwnerRetryAt, getOwnerCleanupQueue, markOwnerRetry,
  startOwnerActivation, markOwnerActivationPhase, abandonOwnerActivation, finalizeOwnerActivation,
  recordOwnerRolloverOutcome, queueOwnerCleanup, removeOwnerCleanupEntries, clearOwnerArchiveFailures,
  noteOwnerArchiveFailure, clearOwnerRolloverRequest,
} from './owner-lifecycle-state.js'
import { readOwnerDialogue, buildOralClueExtractionPrompt, parseOralClues, fallbackOralClues } from './owner-dialogue.js'
import { ownerWelcomeText, buildOwnerRolloverBootstrap, buildWorkspaceRepairNote } from './owner-bootstrap.js'
import { workspacePathOf } from './workspace-compat.js'

export function createOwnerLifecycleRuntime({ store, get, backup, llm, deliverToSession, deliverOwnerBacklog, resolveOwnerWorkspace }) {
  function queueOwnerForArchival(sid, reason = '') {
    return queueOwnerCleanup(store, sid, reason || 'cleanup')
  }

  async function processOwnerArchiveQueue(limit = 20) {
    const initial = store.loadState()
    const queue = getOwnerCleanupQueue(initial)
    if (!queue.length) { clearOwnerArchiveFailures(store); return [] }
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
    if (remove.size) {
      removeOwnerCleanupEntries(store, remove)
      if (done.length) store.appendAudit({ type: 'owner_sessions_archived', ids: done })
    }
    for (const [id, e] of Object.entries(failures)) noteOwnerArchiveFailure(store, { sessionId: id, error: e, now })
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
      const cwd = workspacePathOf(get('workspaceRegistry'), ws) || settings.channels?.newSessionCwd || os.homedir()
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
    if (getOwnerRetryAt(trySt, OWNER_RETRY_KIND.WORKSPACE_REPAIR) && now - getOwnerRetryAt(trySt, OWNER_RETRY_KIND.WORKSPACE_REPAIR) < 10 * 60000) return ''
    markOwnerRetry(store, OWNER_RETRY_KIND.WORKSPACE_REPAIR, now)
    let candidate = null; let activation = null
    try {
      candidate = await createOwnerSessionCandidate(settings, { strictTitle: false })
      const ws = candidate.ws || await resolveOwnerWorkspace(settings)
      activation = startOwnerActivation(store, { kind: OWNER_ACTIVATION_KIND.WORKSPACE_REPAIR, fromSessionId: oldSid, candidateSessionId: candidate.sid, reason: 'workspace_repair', workspaceId: ws?.id || '', workspace: ws?.title || '', path: workspacePathOf(get('workspaceRegistry'), ws) || '', now })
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
    const act = getOwnerActivation(store.loadState())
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
    const request = getOwnerRotation(store.loadState())
    if (!request || request.status !== OWNER_ROLLOVER_STATUS.REQUESTED) return { skipped: true }
    if (getOwnerActivation(store.loadState())) return { waiting: true }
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
    activation = startOwnerActivation(store, { kind: OWNER_ACTIVATION_KIND.ROLLOVER, fromSessionId: oldSid, candidateSessionId: candidate.sid, requestedAt: request.requestedAt, reason: request.reason || 'manual', ratio: request.ratio || 0, workspaceId: candidate.ws?.id || '', workspace: candidate.ws?.title || '', path: workspacePathOf(get('workspaceRegistry'), candidate.ws) || '', now: Date.now() })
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
      const cur = getOwnerRotation(store.loadState())
      if (cur && cur.status === OWNER_ROLLOVER_STATUS.REQUESTED) recordOwnerRolloverOutcome(store, { request: cur, status: OWNER_ROLLOVER_STATUS.FAILED, error: e, attemptedSessionId: candidate.sid })
      else abandonOwnerActivation(store, { id: activation.id, reason: 'rollover_failed' })
      return { ok: false, error: String(e?.message || e) }
    }
    return { ok: true, from: oldSid, to: candidate.sid }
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
    if (getOwnerRetryAt(st, OWNER_RETRY_KIND.FIRST_USE) && now - getOwnerRetryAt(st, OWNER_RETRY_KIND.FIRST_USE) < 10 * 60000) return ''
    markOwnerRetry(store, OWNER_RETRY_KIND.FIRST_USE, now)
    let candidate = null; let activation = null
    try {
      candidate = await createOwnerSessionCandidate(settings, { strictTitle: false })
      activation = startOwnerActivation(store, { kind: OWNER_ACTIVATION_KIND.FIRST_USE, candidateSessionId: candidate.sid, reason: 'first_use', workspaceId: candidate.ws?.id || '', workspace: candidate.ws?.title || '', path: workspacePathOf(get('workspaceRegistry'), candidate.ws) || '', now })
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

  return { queueOwnerForArchival, processOwnerArchiveQueue, discardOwnerSessionCandidate, createOwnerSessionCandidate, adoptOwnerSessionCandidate, rotateOwnerSessionToWorkspace, recoverOwnerSessionActivation, tryRequestedOwnerSessionRollover, ensureOwnerSession }
}
