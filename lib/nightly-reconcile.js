// N16 每晚 03:00 轻量任务状态盘点：不引入事件溯源；冻结自动动作，用实际证据核对看板，明确则纠正、疑点标待核对。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { localDateString } from './store.js'
import { isTaskClosedByArchivedSession } from './archived-sessions.js'

export const NIGHTLY_START_MIN = 3 * 60
export const NIGHTLY_WINDOW_MIN = 60
export const NIGHTLY_DEADLINE_MS = 15 * 60 * 1000
// 盘点超时/失败后的重试：仅在当日中午前允许（深夜额度不足时等早上恢复）；最多 7 次。
export const NIGHTLY_RETRY_MAX = 7
export const NIGHTLY_RETRY_DELAYS_MS = [15, 20, 30, 45, 60, 90, 120].map((m) => m * 60000)
export const NIGHTLY_RETRY_UNTIL_HOUR = 12
export const RESTORE_RECONCILE_MARKER = 'reconcile-after-restore.json'

function writeFileAtomic(file, text) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(file)}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`)
  try { fs.writeFileSync(tmp, text, 'utf8'); fs.renameSync(tmp, file) }
  catch (e) { try { fs.unlinkSync(tmp) } catch { /* ignore */ } throw e }
}

function clip(s, n = 300) {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim()
  return x.length > n ? x.slice(0, n - 1) + '…' : x
}

// 纯调度判断：03:00–03:59 当日首次触发；运行中冻结，超过15分钟自动解除超时；每天首次一次。
// 失败/超时后：在当日 12:00 前按 nextRetryAt 重试（次数上限 NIGHTLY_RETRY_MAX），成功/用尽即停。
export function inspectNightlyReconcile(state, now = Date.now()) {
  const nr = state && typeof state === 'object' ? state.nightlyReconcile : null
  const d = new Date(now)
  const date = localDateString(d)
  // 老板手动请求立即盘点：不受03点窗口限制，等待下一 tick 投递。
  if (nr && nr.status === 'requested') return { phase: 'due', date: nr.date || date, rec: nr, manual: (nr.requestedBy || 'manual') === 'manual' }
  if (nr && nr.status === 'running') {
    if (now >= (Number(nr.deadlineAt) || 0)) return { phase: 'expired', date, rec: nr }
    return { phase: 'active', date, rec: nr }
  }
  if (nr && (nr.status === 'timeout' || nr.status === 'failed') && nr.date === date
      && (Number(nr.retryCount) || 0) < NIGHTLY_RETRY_MAX && Number(nr.nextRetryAt) > 0
      && now >= Number(nr.nextRetryAt) && d.getHours() < NIGHTLY_RETRY_UNTIL_HOUR) {
    return { phase: 'due', date, rec: nr, retry: true }
  }
  const mins = d.getHours() * 60 + d.getMinutes()
  if (mins >= NIGHTLY_START_MIN && mins < NIGHTLY_START_MIN + NIGHTLY_WINDOW_MIN && nr?.date !== date) return { phase: 'due', date, rec: nr || null }
  return { phase: 'none', date, rec: nr || null }
}

export function beginNightlyReconcile(store, now = Date.now(), date = localDateString(new Date(now))) {
  const st = store.loadState()
  const prev = st.nightlyReconcile
  const requestedBy = prev && prev.status === 'requested' ? (prev.requestedBy || 'manual') : ''
  const manual = requestedBy === 'manual'
  const runId = 'nr-' + Number(now).toString(36) + '-' + crypto.randomBytes(4).toString('hex')
  const retryCount = prev && prev.date === date && (prev.status === 'timeout' || prev.status === 'failed') ? (Number(prev.retryCount) || 0) : 0
  st.nightlyReconcile = { date, status: 'running', runId, startedAt: now, deadlineAt: now + NIGHTLY_DEADLINE_MS, retryCount, nextRetryAt: 0, ...(requestedBy ? { requestedBy, manual, requestedAt: prev.requestedAt || now } : {}) }
  store.saveState(st)
  store.appendAudit({ type: 'nightly_reconcile_started', date, runId, deadlineAt: st.nightlyReconcile.deadlineAt, retryCount, ...(requestedBy ? { requestedBy, manual } : {}) })
  return st.nightlyReconcile
}

// 旧轮超时/已被替换后，迟到的工具调用不能结束或污染新一轮；所有盘点写动作核对本轮 runId。
export function matchesNightlyRun(state, runId) {
  const nr = state && typeof state === 'object' ? state.nightlyReconcile : null
  return !!(nr && nr.status === 'running' && nr.runId && runId && String(runId) === String(nr.runId))
}

export function requestNightlyReconcile(store, now = Date.now(), { reason = 'manual' } = {}) {
  const st = store.loadState()
  const nr = st.nightlyReconcile
  if (nr && nr.status === 'running' && now < (Number(nr.deadlineAt) || 0)) return { ok: false, error: '已有每晚盘点正在进行，等它 finish 或满15分钟超时后再触发。' }
  if (nr && nr.status === 'running') timeoutNightlyReconcile(store, now)
  st.nightlyReconcile = { date: localDateString(new Date(now)), status: 'requested', requestedAt: now, requestedBy: String(reason || 'manual') }
  store.saveState(st)
  store.appendAudit({ type: 'nightly_reconcile_requested', date: st.nightlyReconcile.date, requestedAt: now, requestedBy: st.nightlyReconcile.requestedBy })
  return { ok: true, rec: st.nightlyReconcile }
}

// 还原后标记：worker 成功写回所选类别、重启 DSH 前写；插件重启后的首个 ready tick 看到它立即请求同一套盘点。
export function restoreReconcileMarkerPath(dataDir) {
  return path.join(String(dataDir || ''), RESTORE_RECONCILE_MARKER)
}

export function writeRestoreReconcileMarker(dataDir, meta = {}, now = Date.now()) {
  const p = restoreReconcileMarkerPath(dataDir)
  const body = { version: 1, reason: 'backup_restore', jobId: String(meta.jobId || ''), snapshotId: String(meta.snapshotId || ''), categories: Array.isArray(meta.categories) ? meta.categories.map(String) : [], restoredFiles: Number(meta.restoredFiles) || 0, createdAt: now }
  writeFileAtomic(p, JSON.stringify(body, null, 2))
  return p
}

export function peekRestoreReconcileMarker(dataDir) {
  try {
    const p = restoreReconcileMarkerPath(dataDir)
    if (!fs.existsSync(p)) return null
    const m = JSON.parse(fs.readFileSync(p, 'utf8'))
    if (!m || typeof m !== 'object' || m.version !== 1) return null
    return m
  } catch { return null }
}

export function markRestoreReconcileMarkerConsumed(dataDir, now = Date.now(), extra = {}) {
  const m = peekRestoreReconcileMarker(dataDir)
  if (!m) return null
  const next = { ...m, consumedAt: now, ...(extra && typeof extra === 'object' ? extra : {}) }
  writeFileAtomic(restoreReconcileMarkerPath(dataDir), JSON.stringify(next, null, 2))
  return next
}

// 看板漏项线索：只从旧台账/任务档案找“有记录但看板没有对应任务”的候选；必须先回原会话/文件核实，不能直接当事实。
export function collectMissingTaskCandidates(tasks, ledger, dossiers, handled = {}, { limit = 30 } = {}) {
  const taskList = Array.isArray(tasks) ? tasks.filter(Boolean) : []
  const taskIds = new Set(taskList.map((t) => String(t.id || '')))
  const linkedInsights = new Set(taskList.map((t) => t.insightId && String(t.insightId)).filter(Boolean))
  const map = new Map()
  for (const it of ledger?.items || []) {
    if (!it || !it.id) continue
    if (linkedInsights.has(String(it.id))) continue
    const candidateId = 'task-insight-' + String(it.id).replace(/^wi:/, '')
    if (taskIds.has(candidateId) || taskIds.has(String(it.id))) continue
    map.set(candidateId, {
      candidateId, sources: 'ledger', title: String(it.title || '未命名工作项'), status: String(it.status || ''),
      summary: clip(it.summary || it.suggestion || '', 320), next: clip((it.nextSteps || [])[0] || '', 120),
      agents: Array.isArray(it.agents) ? it.agents.join('/') : '', stamp: Number(it.recentAt) || 0,
    })
  }
  for (const [key, d] of Object.entries(dossiers && typeof dossiers === 'object' ? dossiers : {})) {
    if (!d || typeof d !== 'object') continue
    const taskId = String(d.taskId || key)
    if (taskIds.has(taskId) || taskIds.has(key)) continue
    const stamp = Math.max(Number(d.updatedAt) || 0, Number(d.createdAt) || 0)
    const prev = map.get(taskId) || map.get(key)
    if (prev) {
      prev.sources = 'ledger+dossier'; prev.dossierChanges = clip(d.changes || d.nextNode || d.requirements || '', 320)
      prev.dossierUpdatedAt = Number(d.updatedAt) || 0; prev.stamp = Math.max(prev.stamp, stamp)
      if (!prev.title) prev.title = String(d.title || '未命名工作项')
    } else {
      map.set(taskId, {
        candidateId: taskId, sources: 'dossier', title: String(d.title || '未命名工作项'), status: '档案存在但看板无此任务',
        summary: clip(d.changes || d.nextNode || d.requirements || '', 320), next: clip(d.nextNode || '', 140),
        agents: '', stamp, dossierUpdatedAt: Number(d.updatedAt) || 0,
      })
    }
  }
  const history = handled && typeof handled === 'object' ? handled : {}
  const out = []
  for (const c of map.values()) {
    const h = history[c.candidateId]
    if (h && h.decision === 'added' && h.addedTaskId && taskIds.has(String(h.addedTaskId))) continue
    if (h && h.decision === 'ignore' && Number(h.stamp) === Number(c.stamp || 0)) continue
    if (h && h.decision === 'need_boss') c.reviewNote = String(h.note || '疑似看板漏项，待老板核对') + (Number(h.stamp) !== Number(c.stamp || 0) ? '（资料有更新，请重核）' : '')
    out.push(c)
  }
  const cap = Number.isFinite(Number(limit)) ? Math.max(1, Math.floor(Number(limit))) : 30
  return out.sort((a, b) => (Number(b.stamp) || 0) - (Number(a.stamp) || 0)).slice(0, cap)
}

function candidateSnapshot(c) {
  return { candidateId: c.candidateId, sources: c.sources || '', title: c.title || '', status: c.status || '', summary: c.summary || '', next: c.next || '', agents: c.agents || '', stamp: Number(c.stamp) || 0, ...(c.dossierUpdatedAt ? { dossierUpdatedAt: c.dossierUpdatedAt } : {}), ...(c.dossierChanges ? { dossierChanges: c.dossierChanges } : {}) }
}

function taskAlreadyPresent(tasks, candidateId) {
  const insightId = 'wi:' + String(candidateId || '').replace(/^task-insight-/, '')
  return (Array.isArray(tasks) ? tasks : []).some((t) => t && (t.id === candidateId || t.insightId === insightId))
}

export function pendingMissingReviews(tasks, ledger, dossiers, handled) {
  const current = collectMissingTaskCandidates(tasks, ledger, dossiers, handled, { limit: 100000 }).filter((c) => c.reviewNote)
  const out = [...current]; const seen = new Set(out.map((c) => c.candidateId))
  const history = handled && typeof handled === 'object' ? handled : {}
  for (const [id, h] of Object.entries(history)) {
    if (!h || h.decision !== 'need_boss' || !h.snapshot || seen.has(id) || taskAlreadyPresent(tasks, id)) continue
    // 来源资料后来被删/被还原掉也不能让老板没核完的疑点静默消失：沿用首次留下待核对时的候选快照继续提醒。
    out.push({ ...candidateSnapshot(h.snapshot), reviewNote: String(h.note || '疑似看板漏项，待老板核对') + '（来源资料已不在，沿用上次线索快照）' })
    seen.add(id)
  }
  return out.slice(0, 30)
}

export function decideMissingCandidate(store, candidateId, decision, note, now = Date.now(), taskId = '') {
  if (!candidateId) return { ok: false, error: '需要 candidateId' }
  if (!['ignore', 'need_boss', 'added'].includes(decision)) return { ok: false, error: 'decision 只能是 ignore、need_boss 或 added' }
  const text = clip(note || '', 300)
  if (decision === 'need_boss' && !text) return { ok: false, error: 'missing_review 需要 note：写清缺什么证据、要老板定什么' }
  if (decision === 'ignore' && !text) return { ok: false, error: 'missing_ignore 需要 note：写清为什么是旧摘要/已由其他任务覆盖/不再做' }
  if (decision === 'added' && !text) return { ok: false, error: 'missing_added 需要 note：写清补建的任务 id 和依据' }
  const tasks = store.loadTasks(), ledger = store.loadLedger(), dossiers = store.loadDossiers()
  const st = store.loadState()
  if (decision === 'added') {
    const addedTaskId = String(taskId || '').trim()
    const task = addedTaskId ? tasks.find((t) => t && t.id === addedTaskId && !t.archived) : null
    if (!addedTaskId) return { ok: false, error: 'missing_added 需要 taskId：刚补回的任务 id（用于关联线索与防重复提醒）' }
    if (!task) return { ok: false, error: `missing_added 找不到未归档任务 ${addedTaskId}；先成功补建任务再留痕` }
    // 记住补回的任务 id：即使线索旧 taskId 与新建随机任务 id 不同，只要该任务还在看板就隐藏已处理线索；任务再丢会重新冒出。
  }
  // added：新任务已在看板，所以候选自然会从“缺项”消失；用 tasks=[] 仍能从原始线索找到它来留痕（但 added 不会像 ignore 那样永久压制以后再次丢失的线索）。
  const list = decision === 'added' ? collectMissingTaskCandidates([], ledger, dossiers, {}) : collectMissingTaskCandidates(tasks, ledger, dossiers, {})
  let c = list.find((x) => x.candidateId === candidateId)
  if (!c) {
    const prior = st.reconcileMissing && typeof st.reconcileMissing === 'object' ? st.reconcileMissing[candidateId] : null
    if (prior?.snapshot && !taskAlreadyPresent(tasks, candidateId)) c = candidateSnapshot(prior.snapshot)
  }
  if (!c) return { ok: false, error: '当前没有这个看板漏项候选（可能已补建任务，或资料已不在台账/档案里）。' }
  st.reconcileMissing = { ...(st.reconcileMissing && typeof st.reconcileMissing === 'object' ? st.reconcileMissing : {}), [candidateId]: { decision, note: text, stamp: Number(c.stamp) || 0, title: c.title, at: now, ...(decision === 'added' ? { addedTaskId: String(taskId).trim() } : {}), snapshot: candidateSnapshot(c) } }
  store.saveState(st)
  store.appendAudit({ type: 'nightly_reconcile_missing_candidate', candidateId, decision, title: c.title, note: text, stamp: Number(c.stamp) || 0 })
  return { ok: true, candidate: c, decision }
}

export function failNightlyReconcile(store, now, error) {
  const st = store.loadState()
  if (!st.nightlyReconcile || st.nightlyReconcile.status !== 'running') return null
  const retryCount = Math.min(NIGHTLY_RETRY_MAX, (Number(st.nightlyReconcile.retryCount) || 0) + 1)
  const nextRetryAt = retryCount < NIGHTLY_RETRY_MAX ? now + NIGHTLY_RETRY_DELAYS_MS[Math.min(retryCount - 1, NIGHTLY_RETRY_DELAYS_MS.length - 1)] : 0
  st.nightlyReconcile = { ...st.nightlyReconcile, status: 'failed', finishedAt: now, error: clip(error, 180), retryCount, nextRetryAt }
  store.saveState(st)
  store.appendAudit({ type: 'nightly_reconcile_failed', error: clip(error, 180), retryCount, nextRetryAt })
  return st.nightlyReconcile
}

export function timeoutNightlyReconcile(store, now) {
  const st = store.loadState()
  const nr = st.nightlyReconcile
  if (!nr || nr.status !== 'running') return null
  const retryCount = Math.min(NIGHTLY_RETRY_MAX, (Number(nr.retryCount) || 0) + 1)
  const nextRetryAt = retryCount < NIGHTLY_RETRY_MAX ? now + NIGHTLY_RETRY_DELAYS_MS[Math.min(retryCount - 1, NIGHTLY_RETRY_DELAYS_MS.length - 1)] : 0
  st.nightlyReconcile = { ...nr, status: 'timeout', finishedAt: now, retryCount, nextRetryAt, summary: '盘点超过15分钟未收到 finish，已自动解除冻结；' + (nextRetryAt ? '将在稍后自动重试。' : '重试次数已用尽。') }
  store.saveState(st)
  store.appendAudit({ type: 'nightly_reconcile_timeout', date: nr.date, runId: nr.runId || '', startedAt: nr.startedAt, retryCount, nextRetryAt })
  return st.nightlyReconcile
}

export function finishNightlyReconcile(store, summary, now = Date.now()) {
  const st = store.loadState()
  const nr = st.nightlyReconcile
  if (!nr || nr.status !== 'running') return { ok: false, error: '当前没有进行中的每晚任务盘点（可能已结束或已超时）。' }
  st.nightlyReconcile = { ...nr, status: 'done', finishedAt: now, nextRetryAt: 0, summary: clip(summary || '已完成盘点', 600) }
  store.saveState(st)
  store.appendAudit({ type: 'nightly_reconcile_finished', date: nr.date, runId: nr.runId || '', summary: clip(summary || '', 300), startedAt: nr.startedAt, finishedAt: now })
  return { ok: true, rec: st.nightlyReconcile }
}

export function markNightlyReview(store, taskId, note, now = Date.now()) {
  if (!taskId) return { ok: false, error: 'mark_review 需要 taskId' }
  const task = store.loadTasks().find((t) => t.id === taskId && !t.archived && !isTaskClosedByArchivedSession(t))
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
  const task = store.loadTasks().find((t) => t.id === taskId && !t.archived && !isTaskClosedByArchivedSession(t))
  if (!task) return { ok: false, error: `没有找到未归档任务 ${taskId}` }
  const patch = { reviewNeeded: false, reviewNote: '', reviewFlaggedAt: 0, reviewClearedAt: now }
  if (typeof store.patchTask === 'function') store.patchTask(taskId, patch, { touch: false })
  else store.upsertTask({ id: taskId, ...patch })
  store.appendAudit({ type: 'nightly_reconcile_review_cleared', taskId, note: clip(note || '', 200) })
  return { ok: true, taskId }
}

export function buildNightlyReconcilePrompt(tasks, now = Date.now(), options = {}) {
  const active = (tasks || []).filter((t) => t && !t.archived && !isTaskClosedByArchivedSession(t))
  const missing = Array.isArray(options?.missingCandidates) ? options.missingCandidates : []
  const runId = options?.runId ? String(options.runId) : ''
  const rq = runId ? ` runId="${runId}"` : ''
  const lines = [
    `[大总管 · 每晚任务状态盘点] ${new Date(now).toLocaleString('zh-CN', { hour12: false })}`,
    '这是每天一次的**任务看板与真实状态对账**，不是普通心跳。不要回「本轮无事」。',
    `⚠️ 盘点期间系统已暂时冻结自动探针恢复、自动派活、定时巡检和今晚备份；只有你调用 dazongguan_reconcile action=finish 后才解冻并开始今晚备份。最多15分钟，超时会自动解除冻结并记超时，务必及时 finish。`,
    ...(runId ? [`本轮 runId=${runId}。本提示所有 dazongguan_reconcile 写操作（mark_review / clear_review / missing_added / missing_ignore / missing_review / finish）都必须带 runId="${runId}"；不带或带错会被拒绝（防止超时的旧轮误结束/污染新一轮）。`] : []),
    '',
    '【必须完成的盘点】逐一核对下面所有非归档任务；不能只看你上下文里记得的或旧台账摘要：',
    ...active.map((t, i) => `${i + 1}. id=${t.id}｜${t.status}${t.reviewNeeded ? '｜待老板核对' : ''}｜${clip(t.title, 70)}｜看板下一步：${clip(t.nextStep || t.nextNode || '（空）', 120)}${t.resumeWhen ? '｜暂停条件：' + clip(t.resumeWhen, 120) : ''}${t.reviewNote ? '｜待核对：' + clip(t.reviewNote, 140) : ''}`),
    '',
  ]
  if (missing.length) {
    lines.push(`【疑似看板漏项 · ${missing.length} 条候选】这些只是台账/档案里的线索，不是事实；看板上没有对应任务，必须单独核实：`)
    for (const c of missing) lines.push(`- candidateId=${c.candidateId}｜线索来源=${c.sources}｜${clip(c.title, 70)}｜记录状态=${c.status || '—'}｜摘要：${clip(c.summary || '', 200)}${c.next ? `｜下一步线索：${clip(c.next, 100)}` : ''}｜资料时间=${c.stamp ? new Date(Number(c.stamp)).toLocaleString('zh-CN', { hour12: false }) : '未知'}${c.reviewNote ? `｜上次待核对：${clip(c.reviewNote, 160)}` : ''}`)
    lines.push(
      '看板漏项处理规则（逐条处理，不得只凭旧台账/档案文字直接新建）：',
      '- 先回原负责 agent 原会话/查实际文件交付，确认确有这件工作、仍有效且看板确实漏了：用 dazongguan_task action=add 补回任务并写清状态/负责/下一步/恢复条件；notes 写「盘点从哪条线索找回+实际证据」，已有任务覆盖的不要重复建。',
      `- 补建成功后调用 dazongguan_reconcile action=missing_added${rq} candidateId=<id> taskId=<补回的任务id> note="实际证据" 把线索记成已补回；该关联任务还在未归档看板时不再重复列这条线索，任务再丢了会重新冒出；不要再用 missing_ignore 代替补建留痕。`,
      `- 确认只是旧摘要、已被拆成现有任务/已在别处完成、老板已取消或不再做：不改看板；调用 dazongguan_reconcile action=missing_ignore${rq} candidateId=<id> note="依据"。同线索资料没更新以后不再反复提。`,
      `- 证据不够、与现有任务冲突、或要老板决定是否恢复：不要建任务/不要猜；调用 dazongguan_reconcile action=missing_review${rq} candidateId=<id> note="缺什么证据/要老板定什么"，系统会继续提醒。`,
    )
  } else {
    lines.push('【疑似看板漏项】本轮台账/任务档案里没有发现「有登记但看板无对应任务」的线索。')
  }
  lines.push(
    '',
    '【证据标准】对每条任务用只读方式核对实际状态：读 dazongguan_dossier / 相关任务档案，回原负责 agent 的原会话看最近实际结果，或检查对应文件、进程、端口、服务、探针。`ledger.json` / E5 台账只是旧摘要，可能滞后，不能单独作为纠错证据；你的对话记忆也不是证据。不要为了盘点重启服务、杀进程、改业务数据、付款或另派新工作。',
    '【怎么处理】',
    '- 证据明确显示看板状态/下一步已错：用 dazongguan_task action=update 纠正（状态、nextStep、时间节点、暂停条件或恢复探针等），在改动说明里写清证据；别把老板明确拍板的决定随意反转。',
    `- 无法核实、证据冲突、需要老板拍板：不要猜、不要改任务状态；调用 dazongguan_reconcile action=mark_review${rq} taskId=<id> note="疑点/缺什么证据/要老板定什么"。`,
    `- 上次标了「待老板核对」、这轮已核实没问题：调用 dazongguan_reconcile action=clear_review${rq} taskId=<id> note="核实结果"。`,
    `- 所有任务和看板漏项候选都核对过后（无论改没改），必须调用 dazongguan_reconcile action=finish${runId ? ` runId="${runId}"` : ''} summary="共核对N条；纠正X条；待核对Y条/哪些；漏项候选M条（补建/忽略/待核对各多少）；其余无变化"；不调用会一直冻结到超时。`,
    '【最后回复老板】白话先给结论：盘点了几条、纠正了什么、哪些仍待核对；有状态变化或正式回复按常驻【汇报规范】用卡片/清单版式；没有变化也要说明已核对范围和仍待您决定的事项。',
  )
  return lines.join('\n')
}
