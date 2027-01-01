// 归档会话与任务的统一对账（2027-01-01）：
// 老板通常完成任务后才归档会话；任务显式关联的全部会话都已归档时，自动收尾并停止提醒/探针/派活。
// 纯函数 + 同步幂等对账（归档集合由调用方通过 readArchivedSessionKeys 读取），不依赖 LLM，可单测。
export const ARCHIVED_CLOSED_REASON = 'linked_sessions_archived'
export const ARCHIVED_CLOSED_SUMMARY = '关联会话已归档，系统自动标记完成'
export const ARCHIVED_CLOSED_PENDING_NOTICE = '关联会话已归档，待确认是否完成（状态已锁定，未自动改动）'
export const ARCHIVED_CLOSED_PROBE_FIELDS = ['resumeProbe', 'doneProbe', 'resumeNextCheckAt', 'resumeCheckState']
export const DISPATCH_PENDING_TTL_MS = 5 * 60 * 1000
const PENDING_FIELDS = ['pendingOwnerSig', 'pendingOwnerAt', 'pendingOwnerSessionKey', 'pendingOwnerText', 'pendingOwnerNextStep']
const PREFIXED_RE = /^([a-z][a-z0-9-]*):(.+)$/i

// 任务显式关联的会话 key：sessionKeys / sessionId / sessionIds / dispatchSession / previousDispatchSession。
// 带 agent 前缀的原样保留；裸 id 做后缀匹配；同一个 id 已有带前缀 key 时去重，不把同一会话算两次。
export function linkedSessionKeys(task) {
  if (!task || typeof task !== 'object') return []
  const prefixed = []
  const bare = []
  const seen = new Set()
  const prefixedIds = new Set()
  const add = (raw) => {
    const s = String(raw ?? '').trim()
    if (!s || seen.has(s)) return
    const m = PREFIXED_RE.exec(s)
    if (m) {
      seen.add(s)
      prefixed.push(s)
      prefixedIds.add(m[2])
    } else {
      seen.add(s)
      bare.push(s)
    }
  }
  for (const k of Array.isArray(task.sessionKeys) ? task.sessionKeys : []) add(k)
  add(task.sessionId)
  for (const id of Array.isArray(task.sessionIds) ? task.sessionIds : []) add(id)
  add(task.dispatchSession)
  add(task.previousDispatchSession)
  return [...prefixed, ...bare.filter((id) => !prefixedIds.has(id))]
}

function refIsArchived(ref, archivedKeys) {
  if (!ref || !archivedKeys || typeof archivedKeys.has !== 'function') return false
  if (PREFIXED_RE.test(ref)) return archivedKeys.has(ref)
  if (archivedKeys.has(ref)) return true
  const suffix = ':' + ref
  for (const k of archivedKeys) if (String(k).endsWith(suffix)) return true
  return false
}

// 至少关联一个显式会话，且去重后的全部关联会话都在归档集合里；部分归档/无关联/读取失败都不算。
export function allLinkedSessionsArchived(task, archivedKeys) {
  const refs = linkedSessionKeys(task)
  if (!refs.length || !archivedKeys || typeof archivedKeys.has !== 'function') return false
  return refs.every((ref) => refIsArchived(ref, archivedKeys))
}

// 人工/派活重开 override：只豁免重开当时已存在的关联会话集合（archivedSessionOverrideKeys 快照）。
// 后续新会话绑定并归档后，当前关联 key 超出快照 → override 自动失效，任务可再次按新归档收尾；旧数据无快照保持原豁免。
export function archiveOverrideApplies(task) {
  if (!task || typeof task !== 'object') return false
  const at = Number(task.archivedSessionManualOverrideAt) || 0
  if (!(at > 0)) return false
  const closedAt = Number(task.archivedSessionClosedAt) || 0
  if (at < closedAt) return false
  if (!Array.isArray(task.archivedSessionOverrideKeys)) return true
  const allowed = new Set(task.archivedSessionOverrideKeys.map(String))
  return linkedSessionKeys(task).every((k) => allowed.has(k))
}

// 该任务是否已由归档会话规则关闭（或 pinned 时标记待确认）：关闭后所有跟进/提醒/探针入口统一跳过。
export function isTaskClosedByArchivedSession(task) {
  if (!task || !(Number(task.archivedSessionClosedAt) > 0)) return false
  const override = Number(task.archivedSessionManualOverrideAt) || 0
  return !(override > 0 && override >= Number(task.archivedSessionClosedAt))
}

// 正在派活/等待新会话回写的任务不能因旧会话归档被收尾，否则新会话绑定/结果跟踪会丢失。
// dispatchPendingAt 是短时发送锁（防止等待 mesh 回包期间被对账关闭），5 分钟过期避免崩溃后永久豁免；
// pendingSessionBind/trackedDone 终态后不再算在途。
export function taskHasInFlightDispatch(task, now = Date.now()) {
  if (!task || typeof task !== 'object') return false
  const pendingAt = Number(task.dispatchPendingAt) || 0
  if (pendingAt > 0 && Math.abs(now - pendingAt) < DISPATCH_PENDING_TTL_MS) return true
  // 只有真正挂着未终态 mesh 任务才算在途；pendingSessionBind 残留但无 meshTaskId（旧数据）不应永久豁免。
  return !!(task.meshTaskId && !task.trackedDone && !task.meshMissing)
}

// 对已归档结案任务重新派活（existingTaskId）的统一守卫：
// - 已结案/待确认：拒绝，要求先用任务工具显式重开，避免派活后失联或下一轮又被关闭；
// - 尚未写标记但唯一关联会话已归档的开放任务：这次派活即人工重开意图，立即写 override（reconcile 不会再关）。
export function prepareDispatchExistingTask(task, archivedKeys, now = Date.now()) {
  if (!task || typeof task !== 'object') return { blocked: false, patch: null, reason: '' }
  if (isTaskClosedByArchivedSession(task)) return { blocked: true, patch: null, reason: 'closed' }
  if (allLinkedSessionsArchived(task, archivedKeys)) {
    // 人工重开快照已被新会话突破、且这些新会话也已全部归档（对账尚未跑到的 ≤30s 窗口）：按已结案拦截，避免再次派活把它重新打开。
    if (Number(task.archivedSessionClosedAt) > 0 && Number(task.archivedSessionManualOverrideAt) > 0 && Array.isArray(task.archivedSessionOverrideKeys) && !archiveOverrideApplies(task)) {
      return { blocked: true, patch: null, reason: 'closed' }
    }
    return { blocked: false, patch: { archivedSessionManualOverrideAt: now, archivedSessionOverrideKeys: linkedSessionKeys(task), archivedSessionPendingConfirm: false }, reason: 'reopened_by_dispatch' }
  }
  return { blocked: false, patch: null, reason: '' }
}

function cleanFollowupFields(task, { pinnedNext, pinnedStatus }) {
  for (const k of PENDING_FIELDS) delete task[k]
  task.syncConflict = ''
  task.reviewNeeded = false
  task.reviewNote = ''
  task.reviewFlaggedAt = 0
  for (const k of ARCHIVED_CLOSED_PROBE_FIELDS) delete task[k]
  if (pinnedStatus) {
    task.archivedSessionPendingConfirm = true
    if (!pinnedNext) {
      task.nextStep = ARCHIVED_CLOSED_PENDING_NOTICE
      if (!task.resultSummary) task.resultSummary = ARCHIVED_CLOSED_PENDING_NOTICE
    }
  } else {
    delete task.archivedSessionPendingConfirm
    if (!pinnedNext) task.nextStep = ''
    if (!task.resultSummary || task.resultSummary === ARCHIVED_CLOSED_PENDING_NOTICE) task.resultSummary = ARCHIVED_CLOSED_SUMMARY
  }
}

// 幂等对账：返回 { changed, closed, markedDone, pinnedPending, cancelledWork, audits } 统计。
// - archived 任务不动；无关联/部分归档/未全部归档不动；
// - 普通任务（含 waiting/review/paused/doing，及已 done）标记关闭；非 done 自动 done（pinned status 除外）；
// - pinnedFields 含 status：不自动改 status，但标记待确认并清除所有待重放/冲突/探针，之后一律停跟进；
// - 人工显式改回非 done 会写 archivedSessionManualOverrideAt，此后不再被同一归档标记反复关闭。
export function reconcileArchivedSessionTasks(store, archivedKeys, now = Date.now()) {
  const stats = { changed: 0, closed: 0, markedDone: 0, pinnedPending: 0, cancelledWork: 0, audits: [] }
  if (!store || !(archivedKeys instanceof Set) || !archivedKeys.size) return stats
  const list = store.loadTasks().map((t) => (t && typeof t === 'object' ? { ...t } : t))
  const closedIds = new Set()
  const changedIds = new Set()
  for (const t of list) {
    if (!t || t.archived) continue
    if (!allLinkedSessionsArchived(t, archivedKeys)) continue
    if (taskHasInFlightDispatch(t, now)) continue
    const closedAt = Number(t.archivedSessionClosedAt) || 0
    const overrideAt = Number(t.archivedSessionManualOverrideAt) || 0
    if (archiveOverrideApplies(t)) {
      // 老板已人工/派活重开，尊重人工决定；只清掉自动结案时留下的摘要/提示，避免重开任务仍显示“系统自动标记完成”。
      const before = JSON.stringify(t)
      const pinnedNext = Array.isArray(t.pinnedFields) && t.pinnedFields.includes('nextStep')
      if (t.resultSummary === ARCHIVED_CLOSED_SUMMARY || t.resultSummary === ARCHIVED_CLOSED_PENDING_NOTICE) t.resultSummary = ''
      if (!pinnedNext && t.nextStep === ARCHIVED_CLOSED_PENDING_NOTICE) t.nextStep = ''
      if (JSON.stringify(t) !== before) changedIds.add(t.id)
      continue
    }
    const pinnedStatus = Array.isArray(t.pinnedFields) && t.pinnedFields.includes('status')
    const pinnedNext = Array.isArray(t.pinnedFields) && t.pinnedFields.includes('nextStep')
    const statusDone = t.status === 'done'
    const pinnedPending = pinnedStatus && !statusDone
    const overrideNewer = closedAt > 0 && overrideAt > 0 && overrideAt >= closedAt
    if (closedAt > 0 && !overrideNewer && (pinnedPending || statusDone)) {
      // 已收尾/已标记的任务仍纳入工作单取消范围（防止旧 queued 工作单残留或重复取消）
      if (statusDone) {
        const doneBefore = JSON.stringify(t)
        if (Object.prototype.hasOwnProperty.call(t, 'archivedSessionPendingConfirm')) delete t.archivedSessionPendingConfirm
        if (!pinnedNext && t.nextStep === ARCHIVED_CLOSED_PENDING_NOTICE) t.nextStep = ''
        if (t.resultSummary === ARCHIVED_CLOSED_PENDING_NOTICE) t.resultSummary = ARCHIVED_CLOSED_SUMMARY
        if (JSON.stringify(t) !== doneBefore) changedIds.add(t.id)
      }
      closedIds.add(t.id)
      continue
    }
    const prevStatus = String(t.status || '')
    const oldKeyCount = linkedSessionKeys(t).length
    const before = JSON.stringify(t)
    t.archivedSessionClosedAt = overrideNewer || !closedAt ? now : closedAt
    t.archivedSessionClosedReason = ARCHIVED_CLOSED_REASON
    t.archivedSessionClosedFromStatus = prevStatus
    cleanFollowupFields(t, { pinnedNext, pinnedStatus: pinnedPending })
    if (pinnedPending) {
      t.updatedAt = now
      if (JSON.stringify(t) !== before) changedIds.add(t.id)
      stats.pinnedPending += 1
      closedIds.add(t.id)
      stats.audits.push({ type: 'task_closed_by_archived_sessions', taskId: t.id, title: String(t.title || '').slice(0, 80), fromStatus: prevStatus, toStatus: t.status, pinnedStatus: true, pendingConfirmation: true, sessionKeyCount: oldKeyCount })
    } else {
      t.status = 'done'
      if (prevStatus !== 'done') { t.statusChangedAt = now; t.updatedAt = now; stats.closed += 1 }
      else stats.markedDone += 1
      if (JSON.stringify(t) !== before) changedIds.add(t.id)
      closedIds.add(t.id)
      stats.audits.push({ type: 'task_closed_by_archived_sessions', taskId: t.id, title: String(t.title || '').slice(0, 80), fromStatus: prevStatus, toStatus: 'done', pinnedStatus: false, pendingConfirmation: false, sessionKeyCount: oldKeyCount })
    }
  }
  if (!closedIds.size && !changedIds.size) return stats

  // 取消这些任务尚未投递的运行时工作单，清掉 activeWorkId，避免旧探针/工单再唤醒。
  let runtimeChanged = false
  const rt = store.loadRuntime()
  if (rt && Array.isArray(rt.items)) {
    for (const x of rt.items) {
      if (!x || x.status !== 'queued' || !x.taskId || !closedIds.has(x.taskId)) continue
      x.status = 'cancelled'
      x.completedAt = now
      x.receiptSummary = '关联会话已归档，任务自动收尾，工作单作废'
      runtimeChanged = true
      stats.cancelledWork += 1
      stats.audits.push({ type: 'runtime_work_cancelled', workId: x.id, taskId: x.taskId, kind: x.kind, reason: '关联会话已归档，任务自动收尾，工作单作废' })
    }
  }
  for (const t of list) {
    if (!t || !closedIds.has(t.id)) continue
    if (t.activeWorkId) { t.activeWorkId = ''; changedIds.add(t.id); runtimeChanged = true }
  }
  stats.changed = changedIds.size
  if (stats.changed) store.saveTasks(list)
  if (runtimeChanged) {
    rt.updatedAt = now
    store.saveRuntime(rt)
  }
  for (const a of stats.audits) {
    try { store.appendAudit(a) } catch { /* 审计失败不影响收尾 */ }
  }
  return stats
}
