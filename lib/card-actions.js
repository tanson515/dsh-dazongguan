// 对话卡片 actions 的结构化任务动作（2027-01-02）：
// 卡片按钮只改任务状态（零 LLM、零会话消息）；这里做输入校验与最小安全补丁，host RPC 与测试共用。
export const CARD_TASK_STATUSES = ['todo', 'doing', 'waiting', 'review', 'paused', 'done']

export function normalizeCardTaskAction(input = {}) {
  const s = (v) => String(v ?? '').replace(/\s+/g, ' ').trim()
  const taskId = s(input?.taskId).slice(0, 200)
  const label = s(input?.label).slice(0, 120)
  const status = s(input?.status)
  const nextStep = s(input?.nextStep).slice(0, 240)
  const resultSummary = s(input?.resultSummary).slice(0, 240)
  if (!taskId) return { ok: false, error: '卡片缺少任务 id，无法直接改任务状态' }
  if (!label) return { ok: false, error: '卡片按钮缺少文案' }
  if (!CARD_TASK_STATUSES.includes(status)) return { ok: false, error: '卡片按钮状态不合法' }
  return { ok: true, value: { taskId, label, status, nextStep, resultSummary } }
}

// 只生成任务看板允许的展示/状态字段；不触发归档、不派活、不发消息、不调用 LLM。
export function buildCardTaskActionPatch(task, action, now = Date.now()) {
  const curStatus = String(task?.status || '')
  const pinnedNext = Array.isArray(task?.pinnedFields) && task.pinnedFields.includes('nextStep')
  const patch = {
    status: action.status,
    reviewNeeded: false,
    reviewNote: '',
    reviewFlaggedAt: 0,
    reviewClearedAt: now,
    syncConflict: '',
  }
  if (curStatus !== action.status) patch.statusChangedAt = now
  if (action.nextStep) patch.nextStep = action.nextStep
  else if (action.status === 'done' && !pinnedNext) patch.nextStep = ''
  if (action.resultSummary) patch.resultSummary = action.resultSummary
  else if (action.status === 'done' && !String(task?.resultSummary || '').trim()) patch.resultSummary = action.label
  return patch
}
