// N16 每晚 03:00 轻量任务状态盘点：不引入事件溯源；冻结自动动作，用实际证据核对看板，明确则纠正、疑点标待核对。
import { localDateString } from './store.js'

export const NIGHTLY_START_MIN = 3 * 60
export const NIGHTLY_WINDOW_MIN = 60
export const NIGHTLY_DEADLINE_MS = 15 * 60 * 1000

function clip(s, n = 300) {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim()
  return x.length > n ? x.slice(0, n - 1) + '…' : x
}

// 纯调度判断：03:00–03:59 当日首次触发；运行中冻结，超过15分钟自动解除超时；每天最多一次。
export function inspectNightlyReconcile(state, now = Date.now()) {
  const nr = state && typeof state === 'object' ? state.nightlyReconcile : null
  const d = new Date(now)
  const date = localDateString(d)
  // 老板手动请求立即盘点：不受03点窗口限制，等待下一 tick 投递。
  if (nr && nr.status === 'requested') return { phase: 'due', date: nr.date || date, rec: nr, manual: true }
  if (nr && nr.status === 'running') {
    if (now >= (Number(nr.deadlineAt) || 0)) return { phase: 'expired', date, rec: nr }
    return { phase: 'active', date, rec: nr }
  }
  const mins = d.getHours() * 60 + d.getMinutes()
  if (mins >= NIGHTLY_START_MIN && mins < NIGHTLY_START_MIN + NIGHTLY_WINDOW_MIN && nr?.date !== date) return { phase: 'due', date, rec: nr || null }
  return { phase: 'none', date, rec: nr || null }
}

export function beginNightlyReconcile(store, now = Date.now(), date = localDateString(new Date(now))) {
  const st = store.loadState()
  const prev = st.nightlyReconcile
  const manual = !!(prev && prev.status === 'requested')
  st.nightlyReconcile = { date, status: 'running', startedAt: now, deadlineAt: now + NIGHTLY_DEADLINE_MS, ...(manual ? { manual: true, requestedAt: prev.requestedAt || now } : {}) }
  store.saveState(st)
  store.appendAudit({ type: 'nightly_reconcile_started', date, deadlineAt: st.nightlyReconcile.deadlineAt, ...(manual ? { manual: true } : {}) })
  return st.nightlyReconcile
}

export function requestNightlyReconcile(store, now = Date.now()) {
  const st = store.loadState()
  const nr = st.nightlyReconcile
  if (nr && nr.status === 'running') return { ok: false, error: '已有每晚盘点正在进行，等它 finish 或满15分钟超时后再触发。' }
  st.nightlyReconcile = { date: localDateString(new Date(now)), status: 'requested', requestedAt: now }
  store.saveState(st)
  store.appendAudit({ type: 'nightly_reconcile_requested', date: st.nightlyReconcile.date, requestedAt: now })
  return { ok: true, rec: st.nightlyReconcile }
}

export function failNightlyReconcile(store, now, error) {
  const st = store.loadState()
  if (!st.nightlyReconcile || st.nightlyReconcile.status !== 'running') return null
  st.nightlyReconcile = { ...st.nightlyReconcile, status: 'failed', finishedAt: now, error: clip(error, 180) }
  store.saveState(st)
  store.appendAudit({ type: 'nightly_reconcile_failed', error: clip(error, 180) })
  return st.nightlyReconcile
}

export function timeoutNightlyReconcile(store, now) {
  const st = store.loadState()
  const nr = st.nightlyReconcile
  if (!nr || nr.status !== 'running') return null
  st.nightlyReconcile = { ...nr, status: 'timeout', finishedAt: now, summary: '盘点超过15分钟未收到 finish，已自动解除冻结；今晚备份可继续。' }
  store.saveState(st)
  store.appendAudit({ type: 'nightly_reconcile_timeout', date: nr.date, startedAt: nr.startedAt })
  return st.nightlyReconcile
}

export function finishNightlyReconcile(store, summary, now = Date.now()) {
  const st = store.loadState()
  const nr = st.nightlyReconcile
  if (!nr || nr.status !== 'running') return { ok: false, error: '当前没有进行中的每晚任务盘点（可能已结束或已超时）。' }
  st.nightlyReconcile = { ...nr, status: 'done', finishedAt: now, summary: clip(summary || '已完成盘点', 600) }
  store.saveState(st)
  store.appendAudit({ type: 'nightly_reconcile_finished', date: nr.date, summary: clip(summary || '', 300), startedAt: nr.startedAt, finishedAt: now })
  return { ok: true, rec: st.nightlyReconcile }
}

export function markNightlyReview(store, taskId, note, now = Date.now()) {
  if (!taskId) return { ok: false, error: 'mark_review 需要 taskId' }
  const task = store.loadTasks().find((t) => t.id === taskId && !t.archived)
  if (!task) return { ok: false, error: `没有找到未归档任务 ${taskId}` }
  const n = clip(note || '', 300)
  if (!n) return { ok: false, error: 'mark_review 需要 note：写清证据冲突/不确定在哪、还需要老板定什么' }
  const patch = { reviewNeeded: true, reviewNote: n, reviewFlaggedAt: now }
  if (typeof store.patchTask === 'function') store.patchTask(taskId, patch, { touch: false })
  else store.upsertTask({ id: taskId, ...patch })
  store.appendAudit({ type: 'nightly_reconcile_review', taskId, note: n })
  return { ok: true, taskId, note: n }
}

export function clearNightlyReview(store, taskId, note = '', now = Date.now()) {
  if (!taskId) return { ok: false, error: 'clear_review 需要 taskId' }
  const task = store.loadTasks().find((t) => t.id === taskId && !t.archived)
  if (!task) return { ok: false, error: `没有找到未归档任务 ${taskId}` }
  const patch = { reviewNeeded: false, reviewNote: '', reviewFlaggedAt: 0, reviewClearedAt: now }
  if (typeof store.patchTask === 'function') store.patchTask(taskId, patch, { touch: false })
  else store.upsertTask({ id: taskId, ...patch })
  store.appendAudit({ type: 'nightly_reconcile_review_cleared', taskId, note: clip(note || '', 200) })
  return { ok: true, taskId }
}

export function buildNightlyReconcilePrompt(tasks, now = Date.now()) {
  const active = (tasks || []).filter((t) => t && !t.archived)
  const lines = [
    `[大总管 · 每晚任务状态盘点] ${new Date(now).toLocaleString('zh-CN', { hour12: false })}`,
    '这是每天一次的**任务看板与真实状态对账**，不是普通心跳。不要回「本轮无事」。',
    `⚠️ 盘点期间系统已暂时冻结自动探针恢复、自动派活、定时巡检和今晚备份；只有你调用 dazongguan_reconcile action=finish 后才解冻并开始今晚备份。最多15分钟，超时会自动解除冻结并记超时，务必及时 finish。`,
    '',
    '【必须完成的盘点】逐一核对下面所有非归档任务；不能只看你上下文里记得的或旧台账摘要：',
    ...active.map((t, i) => `${i + 1}. id=${t.id}｜${t.status}${t.reviewNeeded ? '｜待老板核对' : ''}｜${clip(t.title, 70)}｜看板下一步：${clip(t.nextStep || t.nextNode || '（空）', 120)}${t.resumeWhen ? '｜暂停条件：' + clip(t.resumeWhen, 120) : ''}${t.reviewNote ? '｜待核对：' + clip(t.reviewNote, 140) : ''}`),
    '',
    '【证据标准】对每条任务用只读方式核对实际状态：读 dazongguan_dossier / 相关任务档案，回原负责 agent 的原会话看最近实际结果，或检查对应文件、进程、端口、服务、探针。`ledger.json` / E5 台账只是旧摘要，可能滞后，不能单独作为纠错证据；你的对话记忆也不是证据。不要为了盘点重启服务、杀进程、改业务数据、付款或另派新工作。',
    '【怎么处理】',
    '- 证据明确显示看板状态/下一步已错：用 dazongguan_task action=update 纠正（状态、nextStep、时间节点、暂停条件或恢复探针等），在改动说明里写清证据；别把老板明确拍板的决定随意反转。',
    '- 无法核实、证据冲突、需要老板拍板：不要猜、不要改任务状态；调用 dazongguan_reconcile action=mark_review taskId=<id> note="疑点/缺什么证据/要老板定什么"。',
    '- 上次标了「待老板核对」、这轮已核实没问题：调用 dazongguan_reconcile action=clear_review taskId=<id> note="核实结果"。',
    '- 所有任务都核对过后（无论改没改），必须调用 dazongguan_reconcile action=finish summary="共核对N条；纠正X条；待核对Y条/哪些；其余无变化"；不调用会一直冻结到超时。',
    '【最后回复老板】白话先给结论：盘点了几条、纠正了什么、哪些仍待核对；有状态变化或正式报表用 REPORT_GUIDE 标准表格；没有变化也要说明已核对范围和仍待您决定的事项。',
  ]
  return lines.join('\n')
}
