// 大总管换会话的状态规则：阈值、忙判定、显式状态转换、失败/过期结局。不再把状态语义藏在调用方的 if 顺序里。
export const OWNER_ROLLOVER_RATIO = 0.75
export const OWNER_ROLLOVER_COOLDOWN_MS = 10 * 60 * 1000
export const OWNER_ROLLOVER_WAIT_MAX_MS = 15 * 60 * 1000

export const OWNER_ROLLOVER_STATUS = Object.freeze({ REQUESTED: 'requested', FAILED: 'failed', EXPIRED: 'expired' })
export const OWNER_ROLLOVER_PHASE = Object.freeze({ WAITING: 'waiting', CANDIDATE_CREATED: 'candidate_created', SWITCHING: 'switching' })
const STATUS_LABELS = {
  [OWNER_ROLLOVER_STATUS.REQUESTED]: '已安排，等旧会话空闲后自动切换',
  [OWNER_ROLLOVER_STATUS.FAILED]: '上次切换失败，旧会话保留；需老板明确要求后重试',
  [OWNER_ROLLOVER_STATUS.EXPIRED]: '等待旧会话超时，已暂缓；下次上下文压力仍高可自动重试',
}

export function ownerRolloverStatusLabel(status) {
  return STATUS_LABELS[status] || '没有待执行的换会话请求'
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
  const prev = st.ownerSessionRotation
  const blocked = rolloverRequestBlockReason(prev, { force })
  if (blocked) return { ok: false, already: true, error: blocked }
  st.ownerSessionRotation = {
    status: OWNER_ROLLOVER_STATUS.REQUESTED,
    phase: OWNER_ROLLOVER_PHASE.WAITING,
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

export function markOwnerRolloverPhase(store, { requestedAt, phase, ...patch }) {
  if (!Object.values(OWNER_ROLLOVER_PHASE).includes(phase)) throw new Error('invalid owner rollover phase: ' + phase)
  const st = store.loadState()
  const cur = st.ownerSessionRotation
  if (!cur || cur.status !== OWNER_ROLLOVER_STATUS.REQUESTED || Number(cur.requestedAt) !== Number(requestedAt)) return null
  st.ownerSessionRotation = { ...cur, ...patch, phase }
  store.saveState(st)
  return st.ownerSessionRotation
}

export function recordOwnerRolloverOutcome(store, { request, status, error = '', attemptedSessionId = '', now = Date.now() } = {}) {
  if (status !== OWNER_ROLLOVER_STATUS.FAILED && status !== OWNER_ROLLOVER_STATUS.EXPIRED) throw new Error('invalid terminal rollover status: ' + status)
  const st = store.loadState()
  const cur = st.ownerSessionRotation
  const base = cur && cur.status === OWNER_ROLLOVER_STATUS.REQUESTED && (!request || Number(cur.requestedAt) === Number(request.requestedAt)) ? cur : (request || cur || {})
  const next = { ...base, status, finishedAt: now, error: String(error?.message || error || (status === 'expired' ? '等待旧会话空闲超时' : '未知错误')).slice(0, 200) }
  delete next.phase
  if (attemptedSessionId) next.attemptedSessionId = attemptedSessionId
  st.ownerSessionRotation = next
  store.saveState(st)
  store.appendAudit({ type: status === OWNER_ROLLOVER_STATUS.EXPIRED ? 'owner_session_rollover_expired' : 'owner_session_rollover_failed', from: next.fromSessionId || '', attempted: attemptedSessionId || '', error: next.error })
  return next
}
