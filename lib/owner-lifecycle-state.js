// 大总管 owner 生命周期状态的唯一入口：版本/归一化、getter、请求、接管事务、清理/积压失败与重试节流。
// 省 token：主会话上下文压力到窗口 50% 就安排同身份换会话（原 75%）；旧会话归档可查，任务/档案/习惯由新会话接管。
import { inheritSessionLinksOnRollover } from './progress.js'

export const OWNER_ROLLOVER_RATIO = 0.5
export const OWNER_ROLLOVER_COOLDOWN_MS = 10 * 60 * 1000
export const OWNER_ROLLOVER_WAIT_MAX_MS = 15 * 60 * 1000
export const OWNER_LIFECYCLE_VERSION = 1

export const OWNER_ROLLOVER_STATUS = Object.freeze({ REQUESTED: 'requested', FAILED: 'failed', EXPIRED: 'expired' })
export const OWNER_ACTIVATION_KIND = Object.freeze({ FIRST_USE: 'first_use', WORKSPACE_REPAIR: 'workspace_repair', ROLLOVER: 'rollover' })
export const OWNER_ACTIVATION_PHASE = Object.freeze({ CANDIDATE_CREATED: 'candidate_created', SWITCHING: 'switching' })
export const OWNER_RETRY_KIND = Object.freeze({ FIRST_USE: OWNER_ACTIVATION_KIND.FIRST_USE, WORKSPACE_REPAIR: OWNER_ACTIVATION_KIND.WORKSPACE_REPAIR })

const STATUS_LABELS = {
  [OWNER_ROLLOVER_STATUS.REQUESTED]: '已安排，等旧会话空闲后自动切换',
  [OWNER_ROLLOVER_STATUS.FAILED]: '上次切换失败，旧会话保留；需老板明确要求后重试',
  [OWNER_ROLLOVER_STATUS.EXPIRED]: '等待旧会话超时，已暂缓；下次上下文压力仍高可自动重试',
}
const ACTIVATION_LABELS = {
  [OWNER_ACTIVATION_KIND.FIRST_USE]: '首次创建大总管会话',
  [OWNER_ACTIVATION_KIND.WORKSPACE_REPAIR]: '修复大总管工作区归属',
  [OWNER_ACTIVATION_KIND.ROLLOVER]: '换大总管工作会话',
}

const objectOrNull = (v) => v && typeof v === 'object' && !Array.isArray(v) ? v : null

// 旧 previousOwnerSessions 迁移到 pendingOwnerCleanup；owner 字段保持扁平以兼容历史 state/backup，仅由本模块归一化并标版本。
export function normalizeOwnerLifecycleState(input = {}) {
  const s = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const { previousOwnerSessions: legacyCleanup = [], ...rest } = s
  const cleanup = [...new Set([
    ...(Array.isArray(s.pendingOwnerCleanup) ? s.pendingOwnerCleanup : []),
    ...(Array.isArray(legacyCleanup) ? legacyCleanup : []),
  ].filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))]
  const out = {
    ...rest,
    ownerLifecycleVersion: OWNER_LIFECYCLE_VERSION,
    pendingOwnerCleanup: cleanup,
    ownerArchiveFailures: objectOrNull(s.ownerArchiveFailures) || {},
    ownerBacklogFailure: objectOrNull(s.ownerBacklogFailure),
    ownerSessionTryAt: Number(s.ownerSessionTryAt) || 0,
    ownerRotateTryAt: Number(s.ownerRotateTryAt) || 0,
  }
  const rotation = objectOrNull(s.ownerSessionRotation)
  const activation = objectOrNull(s.ownerSessionActivation)
  const lastRotation = objectOrNull(s.lastOwnerRotation)
  const patrol = objectOrNull(s.ownerRolloverPatrolPending)
  if (rotation) out.ownerSessionRotation = rotation; else delete out.ownerSessionRotation
  if (activation) out.ownerSessionActivation = activation; else delete out.ownerSessionActivation
  if (lastRotation) out.lastOwnerRotation = lastRotation; else delete out.lastOwnerRotation
  if (patrol) out.ownerRolloverPatrolPending = patrol; else delete out.ownerRolloverPatrolPending
  return out
}

export function getOwnerRotation(state) { return objectOrNull(state?.ownerSessionRotation) }
export function getOwnerActivation(state) { return objectOrNull(state?.ownerSessionActivation) }
export function getOwnerLastRotation(state) { return objectOrNull(state?.lastOwnerRotation) }
export function getOwnerRolloverPatrol(state) { return objectOrNull(state?.ownerRolloverPatrolPending) }
export function getOwnerBacklogFailure(state) { return objectOrNull(state?.ownerBacklogFailure) }
export function getOwnerArchiveFailures(state) { return objectOrNull(state?.ownerArchiveFailures) || {} }
export function getOwnerCleanupQueue(state) { return Array.isArray(state?.pendingOwnerCleanup) ? state.pendingOwnerCleanup.filter((x) => typeof x === 'string' && x.trim()) : [] }

export function getOwnerRetryAt(state, kind) {
  if (kind === OWNER_RETRY_KIND.FIRST_USE) return Number(state?.ownerSessionTryAt) || 0
  if (kind === OWNER_RETRY_KIND.WORKSPACE_REPAIR) return Number(state?.ownerRotateTryAt) || 0
  return 0
}

export function markOwnerRetry(store, kind, now = Date.now()) {
  const st = store.loadState()
  if (kind === OWNER_RETRY_KIND.FIRST_USE) st.ownerSessionTryAt = now
  else if (kind === OWNER_RETRY_KIND.WORKSPACE_REPAIR) st.ownerRotateTryAt = now
  else throw new Error('invalid owner retry kind: ' + kind)
  store.saveState(st)
  return now
}

export function clearOwnerRetry(store, kind) {
  const st = store.loadState()
  if (kind === OWNER_RETRY_KIND.FIRST_USE) st.ownerSessionTryAt = 0
  else if (kind === OWNER_RETRY_KIND.WORKSPACE_REPAIR) { st.ownerSessionTryAt = 0; st.ownerRotateTryAt = 0 }
  else throw new Error('invalid owner retry kind: ' + kind)
  store.saveState(st)
}

export function ownerRolloverStatusLabel(status) {
  if (Object.prototype.hasOwnProperty.call(STATUS_LABELS, status)) return STATUS_LABELS[status]
  return status ? `状态异常（${String(status)}），请老板确认后再重试` : '状态未知'
}

export function ownerActivationLabel(kind) {
  return ACTIVATION_LABELS[kind] || '处理大总管会话接管'
}

export function ownerPressureRatio(sample) {
  const pressure = Number(sample?.pressureTokens)
  const window = Number(sample?.contextWindow)
  if (!Number.isFinite(pressure) || !Number.isFinite(window) || window <= 0 || pressure < 0) return 0
  return Math.max(0, Math.min(1, pressure / window))
}

// 旧会话“忙”只看真正还在跑的 turn / 等老板回答的输入 / 待处理的用户排队；纯 context 注入不算忙。
export function ownerSessionBusy(state) {
  if (!state) return true
  if (state.running) return true
  if (Array.isArray(state.pendingInput) && state.pendingInput.length > 0) return true
  if (Array.isArray(state.queue)) return state.queue.some((item) => item?.placement !== 'context')
  return false
}

export function rolloverRequestBlockReason(prev, { force = false } = {}) {
  if (!prev) return ''
  if (prev.status === OWNER_ROLLOVER_STATUS.REQUESTED) return '已经安排换新会话，等当前回复结束、会话空闲后会自动执行。'
  if (prev.status === OWNER_ROLLOVER_STATUS.FAILED) return force ? '' : '上次换新会话失败，已保留旧会话；请老板明确要求后再重试。'
  if (prev.status === OWNER_ROLLOVER_STATUS.EXPIRED) return '' // 等太久不是硬失败，允许新的高压力请求覆盖
  return force ? '' : '换会话记录状态异常，请老板明确要求后重试。'
}

export function shouldAutoRequestOwnerRollover(state, sample, now = Date.now()) {
  if (!state || typeof state !== 'object') return false
  const prev = state.ownerSessionRotation
  if (prev && prev.status !== OWNER_ROLLOVER_STATUS.EXPIRED) return false
  const last = state.lastOwnerRotation
  if (last && now - (Number(last.at) || 0) < OWNER_ROLLOVER_COOLDOWN_MS) return false
  return ownerPressureRatio(sample) >= OWNER_ROLLOVER_RATIO
}

export function requestOwnerSessionRollover(store, { now = Date.now(), reason = 'manual', force = false, fromSessionId = '', requestedBy = 'owner', ratio = 0 } = {}) {
  const settings = store.loadSettings()
  const oldSid = String(fromSessionId || settings.channels?.sessionId || '').trim()
  if (!oldSid) return { ok: false, error: '当前没有大总管会话可切换。' }
  const st = store.loadState()
  if (st.ownerSessionActivation) return { ok: false, error: `正在${ownerActivationLabel(st.ownerSessionActivation.kind)}，等当前接管完成后再请求换会话。` }
  const prev = st.ownerSessionRotation
  const blocked = rolloverRequestBlockReason(prev, { force })
  if (blocked) return { ok: false, already: true, error: blocked }
  st.ownerSessionRotation = {
    status: OWNER_ROLLOVER_STATUS.REQUESTED,
    requestedAt: now,
    fromSessionId: oldSid,
    reason: String(reason || 'manual').slice(0, 300),
    requestedBy: String(requestedBy || 'owner').slice(0, 80),
    ratio: Number(ratio) || 0,
  }
  store.saveState(st)
  store.appendAudit({ type: 'owner_session_rollover_requested', from: oldSid, reason: st.ownerSessionRotation.reason, requestedBy: st.ownerSessionRotation.requestedBy, ratio: st.ownerSessionRotation.ratio })
  return { ok: true, request: st.ownerSessionRotation }
}

// 一次进行中的 owner 接管事务（首次创建 / 工作区修复 / 换会话）。整个项目同一时刻只能有一个。
export function startOwnerActivation(store, { kind, fromSessionId = '', candidateSessionId = '', requestedAt = 0, reason = '', ratio = 0, workspaceId = '', workspace = '', path = '', now = Date.now() } = {}) {
  if (!Object.values(OWNER_ACTIVATION_KIND).includes(kind)) throw new Error('invalid owner activation kind: ' + kind)
  const candidate = String(candidateSessionId || '').trim()
  if (!candidate) return null
  const st = store.loadState()
  if (st.ownerSessionActivation) return null
  const act = {
    id: `${kind}:${now}:${candidate}`,
    kind,
    phase: OWNER_ACTIVATION_PHASE.CANDIDATE_CREATED,
    fromSessionId: String(fromSessionId || ''),
    candidateSessionId: candidate,
    candidateCreatedAt: now,
    requestedAt: Number(requestedAt) || 0,
    reason: String(reason || '').slice(0, 300),
    ratio: Number(ratio) || 0,
    oralClueCount: 0,
    oralClueMode: 'none',
    workspaceId: String(workspaceId || ''),
    workspace: String(workspace || ''),
    path: String(path || ''),
    createdAt: now,
    updatedAt: now,
  }
  st.ownerSessionActivation = act
  store.saveState(st)
  store.appendAudit({ type: 'owner_session_activation_started', activationId: act.id, kind, candidate, from: act.fromSessionId })
  return act
}

export function markOwnerActivationPhase(store, { id, phase, oralClueCount, oralClueMode, now = Date.now() } = {}) {
  if (!Object.values(OWNER_ACTIVATION_PHASE).includes(phase)) throw new Error('invalid owner activation phase: ' + phase)
  const st = store.loadState()
  const cur = st.ownerSessionActivation
  if (!cur || cur.id !== id) return null
  const next = { ...cur, phase, updatedAt: now }
  if (oralClueCount !== undefined) next.oralClueCount = Math.max(0, Number(oralClueCount) || 0)
  if (oralClueMode !== undefined) next.oralClueMode = String(oralClueMode || 'none')
  st.ownerSessionActivation = next
  store.saveState(st)
  return next
}

export function abandonOwnerActivation(store, { id, resetRetry = false, reason = '', now = Date.now() } = {}) {
  const st = store.loadState()
  const act = st.ownerSessionActivation
  if (!act || (id && act.id !== id)) return null
  delete st.ownerSessionActivation
  if (resetRetry) {
    if (act.kind === OWNER_ACTIVATION_KIND.FIRST_USE) st.ownerSessionTryAt = 0
    if (act.kind === OWNER_ACTIVATION_KIND.WORKSPACE_REPAIR) { st.ownerSessionTryAt = 0; st.ownerRotateTryAt = 0 }
  }
  store.saveState(st)
  store.appendAudit({ type: 'owner_session_activation_abandoned', activationId: act.id, kind: act.kind, candidate: act.candidateSessionId || '', reason: reason || (resetRetry ? 'recovered_cleanup' : 'aborted'), resetRetry: !!resetRetry, now })
  return act
}

// 接管成功收尾（正常路径或崩溃恢复共用）：按 kind 写各自的成功记录/巡检标志/旧会话清理队列，清 activation。
export function finalizeOwnerActivation(store, { activation = null, recovered = false, now = Date.now() } = {}) {
  const st = store.loadState()
  const act = activation || st.ownerSessionActivation
  if (!act) return null
  delete st.ownerSessionActivation
  let queuedOld = false
  if (act.fromSessionId && act.fromSessionId !== act.candidateSessionId) {
    const q = Array.isArray(st.pendingOwnerCleanup) ? st.pendingOwnerCleanup : []
    if (!q.includes(act.fromSessionId)) { st.pendingOwnerCleanup = [...q, act.fromSessionId]; queuedOld = true }
  }
  let event = null
  if (act.kind === OWNER_ACTIVATION_KIND.ROLLOVER) {
    st.lastOwnerRotation = {
      at: now,
      fromSessionId: act.fromSessionId || '',
      toSessionId: act.candidateSessionId,
      reason: act.reason || 'manual',
      requestedAt: Number(act.requestedAt) || 0,
      ratio: Number(act.ratio) || 0,
      oralClueCount: Number(act.oralClueCount) || 0,
      oralClueMode: act.oralClueMode || 'none',
      ...(recovered ? { recoveredAt: now } : {}),
    }
    delete st.ownerSessionRotation
    st.ownerRolloverPatrolPending = { sessionId: act.candidateSessionId, at: now, reason: act.reason || 'manual', ...(recovered ? { recovered: true } : {}) }
    event = { type: recovered ? 'owner_session_rollover_recovered' : 'owner_session_context_rotated', from: act.fromSessionId || '', to: act.candidateSessionId, reason: act.reason || 'manual', ratio: Number(act.ratio) || 0, requestedAt: Number(act.requestedAt) || 0, oralClueCount: Number(act.oralClueCount) || 0, oralClueMode: act.oralClueMode || 'none', ...(recovered ? { recovered: true } : {}) }
  } else if (act.kind === OWNER_ACTIVATION_KIND.FIRST_USE) {
    st.ownerSessionTryAt = 0
    event = { type: 'owner_session_created', sessionId: act.candidateSessionId, workspaceId: act.workspaceId || '', workspace: act.workspace || '', path: act.path || '', ...(recovered ? { recovered: true } : {}) }
  } else if (act.kind === OWNER_ACTIVATION_KIND.WORKSPACE_REPAIR) {
    st.ownerSessionTryAt = 0; st.ownerRotateTryAt = 0
    event = { type: 'owner_session_rotated', from: act.fromSessionId || '', to: act.candidateSessionId, workspaceId: act.workspaceId || '', workspace: act.workspace || '', path: act.path || '', ...(recovered ? { recovered: true } : {}) }
  }
  store.saveState(st)
  if (queuedOld) store.appendAudit({ type: 'owner_session_archive_queued', sessionId: act.fromSessionId, reason: 'superseded_owner' })
  if (event) store.appendAudit(event)
  if (act.kind === OWNER_ACTIVATION_KIND.ROLLOVER) {
    try {
      const inherited = inheritSessionLinksOnRollover(store.loadTasks(), act.fromSessionId, act.candidateSessionId, now)
      if (inherited.changed) {
        store.saveTasks(inherited.tasks)
        store.appendAudit({ type: 'owner_task_links_inherited', from: act.fromSessionId || '', to: act.candidateSessionId, changed: inherited.changed })
      }
    } catch (e) { store.appendAudit({ type: 'owner_task_links_inherit_error', error: String(e?.message || e).slice(0, 160) }) }
  }
  return act
}

export function clearOwnerRolloverRequest(store, { requestedAt = null } = {}) {
  const st = store.loadState()
  const cur = st.ownerSessionRotation
  if (!cur || (requestedAt !== null && Number(cur.requestedAt) !== Number(requestedAt))) return null
  delete st.ownerSessionRotation
  store.saveState(st)
  return cur
}

export function recordOwnerRolloverOutcome(store, { request, status, error = '', attemptedSessionId = '', now = Date.now() } = {}) {
  if (status !== OWNER_ROLLOVER_STATUS.FAILED && status !== OWNER_ROLLOVER_STATUS.EXPIRED) throw new Error('invalid terminal rollover status: ' + status)
  const st = store.loadState()
  const cur = st.ownerSessionRotation
  const base = cur && cur.status === OWNER_ROLLOVER_STATUS.REQUESTED && (!request || Number(cur.requestedAt) === Number(request.requestedAt)) ? cur : (request || cur || {})
  const next = { ...base, status, finishedAt: now, error: String(error?.message || error || (status === 'expired' ? '等待旧会话空闲超时' : '未知错误')).slice(0, 200) }
  if (attemptedSessionId) next.attemptedSessionId = attemptedSessionId
  st.ownerSessionRotation = next
  if (st.ownerSessionActivation?.kind === OWNER_ACTIVATION_KIND.ROLLOVER) delete st.ownerSessionActivation
  store.saveState(st)
  store.appendAudit({ type: status === OWNER_ROLLOVER_STATUS.EXPIRED ? 'owner_session_rollover_expired' : 'owner_session_rollover_failed', from: next.fromSessionId || '', attempted: attemptedSessionId || '', error: next.error })
  return next
}

export function clearOwnerRolloverPatrol(store) {
  const st = store.loadState()
  const pending = st.ownerRolloverPatrolPending || null
  if (!pending) return null
  delete st.ownerRolloverPatrolPending
  store.saveState(st)
  return pending
}

// 归档/积压投递失败的唯一写入入口：attempts 累计，首次和每 10 分钟最多一条审计，成功/队列清空由调用方清记录。
export function noteOwnerArchiveFailure(store, { sessionId, error = '', now = Date.now() } = {}) {
  const id = String(sessionId || '').trim()
  if (!id) return null
  const st = store.loadState()
  const prev = getOwnerArchiveFailures(st)[id] || {}
  const attempts = (Number(prev.attempts) || 0) + 1
  const shouldAudit = attempts === 1 || now - (Number(prev.lastAuditAt) || 0) >= 10 * 60000
  const next = { attempts, lastError: String(error?.message || error || '未知错误').slice(0, 240), lastAt: now, lastAuditAt: shouldAudit ? now : (Number(prev.lastAuditAt) || 0) }
  st.ownerArchiveFailures = { ...getOwnerArchiveFailures(st), [id]: next }
  store.saveState(st)
  if (shouldAudit) store.appendAudit({ type: 'owner_session_archive_failed', sessionId: id, attempts, error: next.lastError })
  return next
}

export function markOwnerArchiveSuccess(store, ids = []) {
  const remove = ids instanceof Set ? ids : new Set(Array.isArray(ids) ? ids : [ids])
  if (!remove.size) return
  const st = store.loadState()
  const cur = getOwnerArchiveFailures(st)
  let changed = false
  const next = { ...cur }
  for (const id of remove) if (Object.prototype.hasOwnProperty.call(next, id)) { delete next[id]; changed = true }
  if (!changed) return
  st.ownerArchiveFailures = next
  store.saveState(st)
}

export function clearOwnerArchiveFailures(store) {
  const st = store.loadState()
  const cur = getOwnerArchiveFailures(st)
  if (!Object.keys(cur).length) return
  st.ownerArchiveFailures = {}
  store.saveState(st)
}

export function queueOwnerCleanup(store, sid, reason = 'cleanup') {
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

export function removeOwnerCleanupEntries(store, ids = []) {
  const remove = ids instanceof Set ? ids : new Set(Array.isArray(ids) ? ids : [ids])
  if (!remove.size) return []
  const st = store.loadState()
  const q = Array.isArray(st.pendingOwnerCleanup) ? st.pendingOwnerCleanup : []
  const removed = q.filter((id) => remove.has(id))
  if (removed.length) {
    st.pendingOwnerCleanup = q.filter((id) => !remove.has(id))
    const failures = { ...getOwnerArchiveFailures(st) }
    for (const id of remove) delete failures[id]
    st.ownerArchiveFailures = failures
    store.saveState(st)
  }
  return removed
}

export function noteOwnerBacklogFailure(store, { sessionId, error = '', now = Date.now() } = {}) {
  const sid = String(sessionId || '').trim()
  if (!sid) return null
  const st = store.loadState()
  const prev = getOwnerBacklogFailure(st)
  const same = prev && prev.sessionId === sid ? prev : null
  const attempts = (Number(same?.attempts) || 0) + 1
  const shouldAudit = attempts === 1 || now - (Number(same?.lastAuditAt) || 0) >= 10 * 60000
  st.ownerBacklogFailure = { sessionId: sid, attempts, lastError: String(error?.message || error || '未知错误').slice(0, 240), lastAt: now, lastAuditAt: shouldAudit ? now : (Number(same?.lastAuditAt) || 0) }
  store.saveState(st)
  if (shouldAudit) store.appendAudit({ type: 'owner_backlog_delivery_failed', sessionId: sid, attempts, error: st.ownerBacklogFailure.lastError })
  return st.ownerBacklogFailure
}

export function clearOwnerBacklogFailure(store) {
  const st = store.loadState()
  if (!getOwnerBacklogFailure(st)) return
  delete st.ownerBacklogFailure
  store.saveState(st)
}

// 给 dazongguan_session status 用的大白话失败摘要；没有失败返回空串。
export function ownerLifecycleIssueText(state) {
  const parts = []
  const archives = Object.entries(getOwnerArchiveFailures(state))
  if (archives.length) {
    const detail = archives.slice(0, 3).map(([id, r]) => `${id}（已试${Number(r?.attempts) || 0}次：${String(r?.lastError || '未知错误')}）`).join('；')
    parts.push(`旧会话清理暂时失败 ${archives.length} 个：${detail}。系统会继续重试。`)
  }
  const backlog = getOwnerBacklogFailure(state)
  if (backlog) {
    parts.push(`未读积压投递失败 ${Number(backlog.attempts) || 0} 次：${String(backlog.lastError || '未知错误')}（最近失败时间 ${new Date(Number(backlog.lastAt) || 0).toLocaleString('zh-CN', { hour12: false })}）。系统会在下次换会话或重试时再投。`)
  }
  return parts.join('\n')
}
