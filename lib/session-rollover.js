// N17：同一个大总管换一个更干净的工作会话（不是换人/继任）。持久任务、档案、习惯不复制进上下文，新会话按需读取。
export const OWNER_ROLLOVER_RATIO = 0.75
export const OWNER_ROLLOVER_COOLDOWN_MS = 10 * 60 * 1000
export const OWNER_ROLLOVER_WAIT_MAX_MS = 15 * 60 * 1000

export function ownerPressureRatio(sample) {
  const pressure = Number(sample?.pressureTokens)
  const window = Number(sample?.contextWindow)
  if (!Number.isFinite(pressure) || !Number.isFinite(window) || window <= 0 || pressure < 0) return 0
  return Math.max(0, Math.min(1, pressure / window))
}

export function shouldAutoRequestOwnerRollover(state, sample, now = Date.now()) {
  if (!state || typeof state !== 'object') return false
  if (state.ownerSessionRotation) return false // requested 等待执行 / failed 需老板手动重试，不每步重复触发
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
  if (prev && prev.status === 'requested') return { ok: false, already: true, error: '已经安排换新会话，等当前回复结束、会话空闲后会自动执行。' }
  if (prev && prev.status === 'failed' && !force) return { ok: false, already: true, error: '上次换新会话失败，已保留旧会话；请老板明确要求后再重试。' }
  st.ownerSessionRotation = { status: 'requested', requestedAt: now, fromSessionId: oldSid, reason: String(reason || 'manual'), requestedBy: String(requestedBy || 'owner'), ratio: Number(ratio) || 0 }
  store.saveState(st)
  store.appendAudit({ type: 'owner_session_rollover_requested', from: oldSid, reason: st.ownerSessionRotation.reason, requestedBy: st.ownerSessionRotation.requestedBy, ratio: st.ownerSessionRotation.ratio })
  return { ok: true, request: st.ownerSessionRotation }
}

export function buildOwnerRolloverBootstrap(oldSid, reason = '') {
  return [
    '[大总管 · 新会话上岗]',
    '你还是同一个大总管，老板没有换人，不是新任或继任；只是原会话太长，换一个干净的工作上下文继续，职责、权限、工作方式都不变。',
    `旧会话 id=${oldSid || '（未记录）'}，系统已归档；只作为历史查证来源，不要把旧会话摘要或你记得的旧状态当成现在的任务事实。`,
    '',
    '不用把旧聊天或全部资料读一遍。先按需读自己的持久配置：',
    '1. 任务看板：dazongguan_task action=list（看状态、下一步、待核对）；需要核对怀疑项再读对应档案。',
    '2. 了解我：dazongguan_habits（用户习惯/偏好）；持久用户资料和偏好也按需查。',
    '3. 只对在跑、等老板决定、暂停、待办任务按需 dazongguan_dossier action=get taskId=<id>；已完成/归档没有疑点不必全读。',
    '4. 以后每次心跳、每晚盘点都会带最新看板摘要；任务、档案、工具回执才是事实，旧台账只是摘要线索。',
    '5. 以后又遇到上下文太长或老板说换会话，可用 dazongguan_session action=rotate 再请求换一个同样的新会话。',
    '',
    '职责照旧：先了解/核实再判断，重要信息写入任务/档案，派活回原 agent 原会话；对老板说人话。',
    '先简短对老板说一句「还是我，大总管；新会话已就绪，后续照常」，不用重新做自我介绍、欢迎或历史汇报；然后照常等老板吩咐/心跳。',
  ].join('\n')
}
