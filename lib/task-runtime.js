// N15 确定性任务运行时：结构化恢复探针 → 到期调度 → 工作单 → E2 强制处理 → 完成验收。
// 仅做只读探针，不接受任意 shell 命令；LLM 只能通过工具配置白名单探针，不能直接改探针结果。
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { taskAdvancePolicy } from './heartbeat.js'
import { isTaskClosedByArchivedSession } from './archived-sessions.js'

const execFileAsync = promisify(execFile)
const KINDS = new Set(['pythonModules', 'http', 'tcp', 'file', 'manual'])
const RETRY_AFTER_MS = 10 * 60 * 1000
const ERROR_RETRY_MS = 5 * 60 * 1000
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function clip(s, n = 300) {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim()
  return x.length > n ? x.slice(0, n - 1) + '…' : x
}

function within(v, lo, hi, dflt) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt
}

export function sanitizeProbe(raw) {
  let p = raw
  if (typeof p === 'string') {
    try { p = JSON.parse(p) } catch { return null }
  }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null
  const kind = String(p.kind || '').trim()
  if (!KINDS.has(kind)) return null
  const timeoutMs = within(p.timeoutMs, 500, 15000, 5000)
  if (kind === 'pythonModules') {
    const modules = [...new Set((Array.isArray(p.modules) ? p.modules : []).map((x) => String(x || '').trim()).filter(Boolean))]
    // 只接受顶层模块名：带点的子模块会迫使 importlib 导入父包并执行其代码，不再是纯读取检查。
    if (!modules.length || modules.length > 40 || modules.some((m) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(m))) return null
    const executable = String(p.executable || 'python').trim() || 'python'
    if (!/^[A-Za-z0-9_./:\\ -]{1,200}$/.test(executable)) return null
    return { kind, modules, executable, timeoutMs }
  }
  if (kind === 'http') {
    let u
    try { u = new URL(String(p.url || '')) } catch { return null }
    if (!['http:', 'https:'].includes(u.protocol) || !LOOPBACK.has(u.hostname)) return null
    const expectStatus = Number(p.expectStatus)
    return { kind, url: u.toString(), expectStatus: Number.isInteger(expectStatus) && expectStatus >= 100 && expectStatus <= 599 ? expectStatus : 200, timeoutMs }
  }
  if (kind === 'tcp') {
    const host = String(p.host || '127.0.0.1').trim()
    const port = Number(p.port)
    if (!LOOPBACK.has(host) || !Number.isInteger(port) || port < 1 || port > 65535) return null
    return { kind, host, port, timeoutMs }
  }
  if (kind === 'file') {
    const fp = String(p.path || '').trim()
    if (!fp || fp.length > 500 || fp.includes('\0') || !path.isAbsolute(fp)) return null
    const mw = p.modifiedWithinMinutes
    const mwOn = !(mw === undefined || mw === null || mw === '' || !Number.isFinite(Number(mw)) || Number(mw) <= 0)
    return {
      kind, path: fp,
      exists: p.exists !== false,
      modifiedWithinMinutes: mwOn ? within(mw, 1, 525600, 0) : 0,
    }
  }
  return { kind: 'manual', question: clip(p.question || '', 200) }
}

export function probeLabel(probe) {
  const p = sanitizeProbe(probe)
  if (!p) return ''
  if (p.kind === 'pythonModules') return `Python 模块可导入（${p.modules.slice(0, 6).join('/')}${p.modules.length > 6 ? ' 等' : ''}）`
  if (p.kind === 'http') return `HTTP 可访问（${p.url}）`
  if (p.kind === 'tcp') return `端口可连接（${p.host}:${p.port}）`
  if (p.kind === 'file') return `文件存在（${clip(p.path, 80)}${p.modifiedWithinMinutes ? ` · ${p.modifiedWithinMinutes} 分钟内更新` : ''}）`
  return `人工核查（${clip(p.question || '需核实条件', 60)}）`
}

async function runPythonProbe(p) {
  const code = 'import importlib.util as u,json,sys; print(json.dumps([m for m in json.loads(sys.argv[1]) if not u.find_spec(m)]))'
  try {
    const r = await execFileAsync(p.executable, ['-B', '-c', code, JSON.stringify(p.modules)], { timeout: p.timeoutMs, windowsHide: true, maxBuffer: 65536 })
    let data
    try { data = JSON.parse(String(r.stdout || '').trim().split(/\r?\n/).pop() || '[]') } catch { return { state: 'error', summary: 'Python 探针返回了看不懂的结果' } }
    const missing = Array.isArray(data) ? data.filter((m) => p.modules.includes(m)) : p.modules
    if (missing.length) return { state: 'not_met', summary: `还缺 Python 模块：${missing.join('、')}` }
    return { state: 'met', summary: `Python 模块都可导入：${p.modules.slice(0, 8).join('、')}${p.modules.length > 8 ? ' 等' : ''}` }
  } catch (e) {
    if (e?.code === 'ENOENT') return { state: 'error', summary: `找不到 Python 可执行文件：${p.executable}` }
    if (e?.killed || e?.signal === 'SIGTERM') return { state: 'error', summary: `Python 探针超时（${p.timeoutMs}ms）` }
    return { state: 'error', summary: `Python 探针运行失败：${clip(e?.message || e, 100)}` }
  }
}

async function runHttpProbe(p) {
  let u
  try { u = new URL(p.url); if (!['http:', 'https:'].includes(u.protocol) || !LOOPBACK.has(u.hostname)) return { state: 'error', summary: 'HTTP 探针只允许本机地址' } } catch { return { state: 'error', summary: 'HTTP 探针地址不合法' } }
  try {
    const r = await fetch(p.url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(p.timeoutMs) })
    if (r.status === p.expectStatus) return { state: 'met', summary: `HTTP ${r.status}（${clip(u.pathname || '/', 60)}）` }
    return { state: 'not_met', summary: `HTTP ${r.status}，期望 ${p.expectStatus}` }
  } catch {
    return { state: 'not_met', summary: `本机地址暂时连不上（${clip(u.host, 40)}）` }
  }
}

function runTcpProbe(p) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: p.host, port: p.port })
    let done = false
    const finish = (r) => { if (done) return; done = true; try { sock.destroy() } catch {} resolve(r) }
    sock.setTimeout(p.timeoutMs)
    sock.once('connect', () => finish({ state: 'met', summary: `端口 ${p.port} 可连接` }))
    sock.once('timeout', () => finish({ state: 'not_met', summary: `端口 ${p.port} 连接超时` }))
    sock.once('error', () => finish({ state: 'not_met', summary: `端口 ${p.port} 暂时连不上` }))
  })
}

async function runFileProbe(p) {
  try {
    const st = await fs.promises.stat(p.path)
    const isFile = st.isFile()
    if (p.exists === false) return isFile || st.isDirectory() ? { state: 'not_met', summary: '文件仍存在' } : { state: 'met', summary: '文件已不存在' }
    if (!isFile) return { state: 'not_met', summary: '路径存在但不是文件' }
    if (p.modifiedWithinMinutes) {
      const ageMin = (Date.now() - st.mtimeMs) / 60000
      if (ageMin > p.modifiedWithinMinutes) return { state: 'not_met', summary: `文件存在但最近 ${p.modifiedWithinMinutes} 分钟未更新` }
      return { state: 'met', summary: `文件存在且最近 ${Math.max(0, Math.floor(ageMin))} 分钟内更新过` }
    }
    return { state: 'met', summary: '文件存在' }
  } catch (e) {
    if (e?.code === 'ENOENT') return p.exists === false ? { state: 'met', summary: '文件已不存在' } : { state: 'not_met', summary: '文件还不存在' }
    return { state: 'error', summary: `文件检查失败：${clip(e?.message || e, 90)}` }
  }
}

export async function runProbe(raw, _opts = {}) {
  const probe = sanitizeProbe(raw)
  const checkedAt = Date.now()
  if (!probe) return { state: 'error', summary: '探针格式不合法', checkedAt, kind: '' }
  let r
  if (probe.kind === 'manual') r = { state: 'unknown', summary: `需人工核实：${clip(probe.question || '请用只读工具核实恢复条件', 100)}` }
  else if (probe.kind === 'pythonModules') r = await runPythonProbe(probe)
  else if (probe.kind === 'http') r = await runHttpProbe(probe)
  else if (probe.kind === 'tcp') r = await runTcpProbe(probe)
  else r = await runFileProbe(probe)
  return { ...r, checkedAt, kind: probe.kind }
}

function runtimeEmpty() { return { version: 1, updatedAt: 0, items: [] } }

function patchRuntimeTask(store, id, patch, opts = {}) {
  if (typeof store.patchTask === 'function') return store.patchTask(id, patch, opts)
  // 兼容轻量测试 store；生产 createStore 始终走 patchTask（可保留 updatedAt）。
  return store.upsertTask({ id, ...patch })
}

function runtimeFieldPinned(task, field) {
  return Array.isArray(task?.pinnedFields) && task.pinnedFields.includes(field)
}

function updateRuntimeConflict(task, { addFields = [], clearFields = [], observedNextStep = '', now = Date.now() } = {}) {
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

function pruneRuntimeItems(rt, now) {
  if (rt.items.length <= 500) return
  // 只裁掉最旧的已终态工作单，绝不丢掉排队中的工作单。
  const terminal = rt.items.map((x, i) => ({ x, i })).filter(({ x }) => x && x.status !== 'queued').sort((a, b) => (Number(a.x.completedAt) || 0) - (Number(b.x.completedAt) || 0))
  while (rt.items.length > 500 && terminal.length) {
    const { x } = terminal.shift()
    const idx = rt.items.indexOf(x)
    if (idx >= 0) rt.items.splice(idx, 1)
  }
  rt.updatedAt = now
}

function cancelQueuedRuntimeItems(store, filter, reason, now = Date.now()) {
  const rt = store.loadRuntime()
  if (!Array.isArray(rt.items) || !rt.items.length) return []
  const cancelled = []
  for (const x of rt.items) {
    if (!x || x.status !== 'queued' || !filter(x)) continue
    x.status = 'cancelled'
    x.completedAt = now
    x.receiptSummary = reason
    cancelled.push(x.id)
    store.appendAudit({ type: 'runtime_work_cancelled', workId: x.id, taskId: x.taskId, kind: x.kind, reason })
  }
  if (cancelled.length) { rt.updatedAt = now; store.saveRuntime(rt) }
  return cancelled
}

// 任务被归档/删除或已经完成（人工或验收通过）后，不再向大总管催一张已无目标的旧工作单。
export function reconcileRuntimeWorkItems(store, now = Date.now()) {
  const byId = new Map(store.loadTasks().map((t) => [t.id, t]))
  const cancelled = cancelQueuedRuntimeItems(store, (x) => {
    if (!x.taskId) return false
    const task = byId.get(x.taskId)
    return !task || !!task.archived || task.status === 'done' || isTaskClosedByArchivedSession(task)
  }, '任务已归档、不存在或已完成，工作单自动作废', now)
  if (cancelled.length) {
    const set = new Set(cancelled)
    for (const t of store.loadTasks()) {
      if (!t.archived && t.activeWorkId && set.has(t.activeWorkId)) patchRuntimeTask(store, t.id, { activeWorkId: '' }, { touch: false })
    }
  }
  return cancelled.length
}

function workId(dedupeKey, now) {
  return 'wk-' + crypto.createHash('sha1').update(String(dedupeKey) + '|' + now).digest('hex').slice(0, 10)
}

export function ensureWorkItem(store, input, now = Date.now()) {
  const rt = store.loadRuntime ? store.loadRuntime() : runtimeEmpty()
  if (!Array.isArray(rt.items)) rt.items = []
  const open = rt.items.find((x) => x && x.status === 'queued' && x.dedupeKey === input.dedupeKey)
  if (open) return { item: open, created: false, runtime: rt }
  let id = workId(input.dedupeKey, now)
  let n = 0
  while (rt.items.some((x) => x && x.id === id)) id = workId(input.dedupeKey, now + (++n))
  const item = {
    id,
    dedupeKey: String(input.dedupeKey || ''),
    taskId: String(input.taskId || ''),
    kind: String(input.kind || 'resume'),
    title: clip(input.title || '任务运行时工作单', 160),
    agent: clip(input.agent || '', 80),
    instruction: clip(input.instruction || '', 1500),
    status: 'queued',
    createdAt: now,
    lastDispatchedAt: 0,
    dispatchCount: 0,
    completedAt: 0,
    receiptSummary: '',
  }
  rt.items.push(item)
  pruneRuntimeItems(rt, now)
  rt.updatedAt = now
  store.saveRuntime(rt)
  store.appendAudit({ type: 'runtime_work_created', workId: id, taskId: item.taskId, kind: item.kind, title: item.title })
  return { item, created: true, runtime: rt }
}

function nextCheckAt(now, everyMs, state) {
  if (state === 'error') return now + Math.min(everyMs, ERROR_RETRY_MS)
  return now + everyMs
}

async function runPool(items, limit, worker) {
  const n = Math.min(Math.max(1, Number(limit) || 1), items.length)
  if (!n) return
  let next = 0
  await Promise.all(Array.from({ length: n }, async () => {
    while (true) {
      const i = next++
      if (i >= items.length) return
      await worker(items[i], i)
    }
  }))
}

// 测试可注入 probe；生产默认 runProbe。
export async function sweepTaskRuntime(store, now = Date.now(), opts = {}) {
  const probe = typeof opts.probe === 'function' ? opts.probe : runProbe
  // 生产并发4但整个 sweep 有定时预算，避免很多慢探针把 tick/心跳拖过 30 秒节拍；注入探针测试默认串行保持可复现。
  const concurrency = typeof opts.probe === 'function' ? (Number(opts.concurrency) || 1) : (Number(opts.concurrency) || 4)
  const budgetMs = Number(opts.budgetMs) > 0 ? Number(opts.budgetMs) : 8000
  const deadline = Date.now() + budgetMs
  const stats = { probed: 0, resumed: 0, notMet: 0, unknown: 0, errors: 0, workCreated: 0, verified: 0, reopened: 0 }
  reconcileRuntimeWorkItems(store, now)
  const snapshots = store.loadTasks()
  const settings = typeof store.loadSettings === 'function' ? store.loadSettings() : null
  // status 被 pinnedFields 锁定的任务不允许运行时自动改状态（恢复/重开都算改 status）。
  const statusPinned = (snap) => runtimeFieldPinned(snap, 'status')
  const autoAllowed = (snap) => taskAdvancePolicy(snap, settings) === 'auto' && !snap.syncConflict?.ambiguous && !statusPinned(snap) && !isTaskClosedByArchivedSession(snap)
  // 默认 manual/只观察任务不自动跑恢复探针；只有显式 auto 或 dispatch 跟踪任务才自动恢复/派工单。
  const pausedSnaps = snapshots.filter((snap) => snap && !snap.archived && snap.status === 'paused' && sanitizeProbe(snap.resumeProbe) && autoAllowed(snap))
  await runPool(pausedSnaps, concurrency, async (snap) => {
    if (Date.now() > deadline) return
    if (!snap || snap.archived || snap.status !== 'paused') return
    const p = sanitizeProbe(snap.resumeProbe)
    if (!p) return
    const everyMs = within(snap.resumeEveryMinutes, 5, 10080, 60) * 60000
    const dueAt = Number(snap.resumeNextCheckAt) || 0
    if (dueAt && now < dueAt) return
    stats.probed += 1
    let result
    try { result = await probe(p, { now }) } catch (e) { result = { state: 'error', summary: `探针异常：${clip(e?.message || e, 100)}` } }
    if (!result || !['met', 'not_met', 'unknown', 'error'].includes(result.state)) result = { state: 'error', summary: '探针没有返回有效结果' }
    const cur = store.loadTasks().find((t) => t.id === snap.id)
    if (!cur || cur.archived || cur.status !== 'paused' || isTaskClosedByArchivedSession(cur)) return
    // 异步探针运行期间策略/歧义/锁定/状态可能已变化：写回前按最新设置与任务重新检查，避免绕过 pin 或回退用户手动改动。
    const curSettings = typeof store.loadSettings === 'function' ? store.loadSettings() : settings
    const curPolicy = taskAdvancePolicy(cur, curSettings)
    if (curPolicy !== 'auto' || cur.syncConflict?.ambiguous || statusPinned(cur)) {
      store.appendAudit({ type: 'runtime_policy_recheck_blocked', taskId: cur.id, stage: 'resume', policy: curPolicy, ambiguous: !!cur.syncConflict?.ambiguous, pinnedStatus: statusPinned(cur) })
      return
    }
    const summary = clip(result.summary || '', 280)
    const common = { resumeCheckedAt: now, resumeCheckState: result.state, resumeCheckNote: summary, resumeCheckKind: p.kind }
    if (result.state === 'met') {
      stats.resumed += 1
      const nextStep = clip(cur.resumeNextStep || '恢复条件已满足，待大总管回原会话续派。', 240)
      const wi = ensureWorkItem(store, {
        dedupeKey: 'resume:' + cur.id,
        taskId: cur.id,
        kind: 'resume',
        title: '续跑：' + clip(cur.title, 80),
        agent: cur.agent || '',
        instruction: `自动探针已确认恢复条件满足：${summary}。任务已由运行时从 paused 恢复为 doing。请按派活铁律回原负责 agent 原会话续跑：先 dazongguan_dispatch action=agents 查任务归口，再 send 带原 session 并带 existingTaskId=${cur.id}，不另建重复卡；若原会话已经在推进同一件事，只核对并更新看板，不重复派。办完调用 dazongguan_work action=receipt id=<本工作单id> outcome=done summary="做了什么/谁在推进"；若无法续派，outcome=blocked，并把任务改回 paused、写清 resumeCheckNote。`,
      }, now)
      if (wi.created) stats.workCreated += 1
      // 真正状态转换才 touch（更新 updatedAt）；内部探针/复查次数不污染“本轮有变化”。
      const conflictBefore = JSON.stringify(cur.syncConflict || null)
      const patch = { ...common, status: 'doing', statusChangedAt: now, resumedAt: now, resumedBy: 'probe', resumeNextCheckAt: 0, activeWorkId: wi.item.id }
      if (runtimeFieldPinned(cur, 'nextStep')) {
        // nextStep 被人工锁定：保留正式下一步，只把建议写入冲突提示；状态转换仍可继续。
        const sameNext = nextStep === String(cur.nextStep || '')
        updateRuntimeConflict(cur, { clearFields: sameNext ? ['status', 'nextStep'] : ['status'], addFields: sameNext ? [] : ['nextStep'], observedNextStep: nextStep, now })
      } else {
        patch.nextStep = nextStep
        updateRuntimeConflict(cur, { clearFields: ['status', 'nextStep'], observedNextStep: nextStep, now })
      }
      if (JSON.stringify(cur.syncConflict || null) !== conflictBefore) patch.syncConflict = cur.syncConflict || ''
      patchRuntimeTask(store, cur.id, patch, { touch: true, at: now })
      store.appendAudit({ type: 'runtime_resumed', taskId: cur.id, title: cur.title, probeKind: p.kind, summary, workId: wi.item.id })
      return
    }
    if (result.state === 'not_met') stats.notMet += 1
    else if (result.state === 'unknown') stats.unknown += 1
    else stats.errors += 1
    patchRuntimeTask(store, cur.id, { ...common, resumeNextCheckAt: nextCheckAt(now, everyMs, result.state) }, { touch: false })
    if (p.kind === 'manual' && result.state === 'unknown') {
      const wi = ensureWorkItem(store, {
        dedupeKey: 'manual:' + cur.id,
        taskId: cur.id,
        kind: 'manual_check',
        title: '人工核实恢复条件：' + clip(cur.title, 70),
        agent: cur.agent || '',
        instruction: `按计划核实暂停任务的恢复条件：${clip(p.question || cur.resumeWhen || '见恢复条件', 180)}。请用只读工具实测：满足就用 dazongguan_task action=update 写 status=doing + resumeCheckNote，并按派活铁律回原 agent 原会话续跑（existingTaskId=${cur.id}）；不满足就保持 paused，写清还缺什么/等谁。完成后调用 dazongguan_work action=receipt id=<本工作单id> outcome=done 或 blocked。`,
      }, now)
      if (wi.created) { stats.workCreated += 1; store.appendAudit({ type: 'runtime_manual_check', taskId: cur.id, workId: wi.item.id }) }
    }
    const oldState = snap.resumeCheckState
    if (result.state === 'error' || oldState !== result.state) store.appendAudit({ type: 'runtime_probe', taskId: cur.id, probeKind: p.kind, state: result.state, summary })
  })

  // 完成验收：只有配置了 doneProbe 的任务才自动验收；旧任务不改变语义。
  const doneSnaps = snapshots.filter((snap) => snap && !snap.archived && snap.status === 'done' && sanitizeProbe(snap.doneProbe) && autoAllowed(snap))
  await runPool(doneSnaps, concurrency, async (snap) => {
    if (Date.now() > deadline) return
    const p = sanitizeProbe(snap.doneProbe)
    // doneProbe 必须机器可判；manual 不能做自动验收（否则永远 unknown 会把 done 反复重开）。
    if (!p || p.kind === 'manual') return
    let cur = store.loadTasks().find((t) => t.id === snap.id)
    if (!cur || cur.archived || cur.status !== 'done' || isTaskClosedByArchivedSession(cur)) return
    const ver = cur.verification && typeof cur.verification === 'object' ? cur.verification : null
    if (ver?.status === 'passed') return
    let result
    try { result = await probe(p, { now }) } catch (e) { result = { state: 'error', summary: `验收探针异常：${clip(e?.message || e, 100)}` } }
    // 异步探针返回后重读最新任务与设置：期间被改成 manual/observe、标歧义、锁定 status 或手动改状态 →
    // 探针结果只审计，不再自动验收/重开，避免竞态绕过 pinnedFields 或覆盖用户刚做的决定。
    cur = store.loadTasks().find((t) => t.id === snap.id)
    if (!cur || cur.archived || cur.status !== 'done' || isTaskClosedByArchivedSession(cur)) return
    const curSettings = typeof store.loadSettings === 'function' ? store.loadSettings() : settings
    const curPolicy = taskAdvancePolicy(cur, curSettings)
    if (curPolicy !== 'auto' || cur.syncConflict?.ambiguous || statusPinned(cur)) {
      store.appendAudit({ type: 'runtime_policy_recheck_blocked', taskId: cur.id, stage: 'done', policy: curPolicy, ambiguous: !!cur.syncConflict?.ambiguous, pinnedStatus: statusPinned(cur) })
      return
    }
    if (cur.verification && typeof cur.verification === 'object' && cur.verification.status === 'passed') return
    const summary = clip(result?.summary || '验收没有返回结果', 260)
    if (result?.state === 'met') {
      stats.verified += 1
      cancelQueuedRuntimeItems(store, (x) => x.taskId === cur.id, '自动验收已通过，旧工作单作废', now)
      patchRuntimeTask(store, cur.id, { verification: { status: 'passed', checkedAt: now, summary, probeKind: p.kind }, activeWorkId: '' }, { touch: false })
      store.appendAudit({ type: 'task_verified', taskId: cur.id, title: cur.title, ok: true, summary })
    } else {
      stats.reopened += 1
      const nextStep = clip('自动验收未通过：' + summary + '；续派原 agent 修复。', 240)
      cancelQueuedRuntimeItems(store, (x) => x.taskId === cur.id && x.kind === 'verification_fix', '新的验收失败已重开，旧修复单由新单取代', now)
      const wi = ensureWorkItem(store, {
        dedupeKey: `verification:${cur.id}:${now}`,
        taskId: cur.id,
        kind: 'verification_fix',
        title: '验收未通过：' + clip(cur.title, 75),
        agent: cur.agent || '',
        instruction: `任务的完成验收未通过：${summary}。任务已被运行时从 done 重开为 doing。请回原负责 agent 原会话修复，修完后重新标记 done（运行时将再次自动验收）；不要只口头说已完成。办完调用 dazongguan_work action=receipt id=<本工作单id> outcome=done/blocked。`,
      }, now)
      if (wi.created) stats.workCreated += 1
      const conflictBefore = JSON.stringify(cur.syncConflict || null)
      const patch = { status: 'doing', statusChangedAt: now, resumedAt: now, resumedBy: 'verification', verification: { status: 'failed', checkedAt: now, summary, probeKind: p.kind }, activeWorkId: wi.item.id }
      if (runtimeFieldPinned(cur, 'nextStep')) {
        const sameNext = nextStep === String(cur.nextStep || '')
        updateRuntimeConflict(cur, { clearFields: sameNext ? ['status', 'nextStep'] : ['status'], addFields: sameNext ? [] : ['nextStep'], observedNextStep: nextStep, now })
      }
      else {
        patch.nextStep = nextStep
        updateRuntimeConflict(cur, { clearFields: ['status', 'nextStep'], observedNextStep: nextStep, now })
      }
      if (JSON.stringify(cur.syncConflict || null) !== conflictBefore) patch.syncConflict = cur.syncConflict || ''
      patchRuntimeTask(store, cur.id, patch, { touch: true, at: now })
      store.appendAudit({ type: 'task_verified', taskId: cur.id, title: cur.title, ok: false, summary })
      store.appendAudit({ type: 'task_reopened', taskId: cur.id, title: cur.title, workId: wi.item.id, summary })
    }
  })
  return stats
}

export function workItemsDue(store, now = Date.now()) {
  const rt = store.loadRuntime()
  return (rt.items || []).filter((x) => {
    if (!x || x.status !== 'queued') return false
    if (!x.lastDispatchedAt) return true
    // 未回执重投：10m、20m、40m…指数退避，最长6小时，避免模型反复没回执时每10分钟打转。
    const tries = Math.max(1, Number(x.dispatchCount) || 1)
    const wait = Math.min(6 * 3600000, RETRY_AFTER_MS * (2 ** (tries - 1)))
    return now - Number(x.lastDispatchedAt) >= wait
  })
}

export function buildRuntimeWorkBlock(items) {
  if (!items || !items.length) return ''
  const lines = ['【任务运行时工作单 · 必须处理，不能以「本轮无事」跳过】']
  for (const wi of items) {
    lines.push(`- id=${wi.id}｜${wi.kind}｜taskId=${wi.taskId || '—'}｜${wi.title}`)
    lines.push(`  要做的事：${wi.instruction}`)
  }
  lines.push('处理完每张工作单后必须调用 dazongguan_work action=receipt id=<工作单id> outcome=done 或 blocked summary="实际做了什么/卡在哪"；不调用回执，工作单会一直挂着并在冷却后重新催办。')
  return lines.join('\n')
}

export function markWorkDispatched(store, ids, now = Date.now()) {
  if (!Array.isArray(ids) || !ids.length) return 0
  const set = new Set(ids.map(String))
  const rt = store.loadRuntime()
  let changed = 0
  for (const x of rt.items || []) {
    if (x && set.has(String(x.id)) && x.status === 'queued') {
      x.lastDispatchedAt = now
      x.dispatchCount = Number(x.dispatchCount || 0) + 1
      changed += 1
    }
  }
  if (changed) { rt.updatedAt = now; store.saveRuntime(rt) }
  return changed
}

export function receiptWorkItem(store, id, outcome, summary, now = Date.now()) {
  if (!id) return { ok: false, error: 'receipt 需要工作单 id' }
  if (!['done', 'blocked'].includes(outcome)) return { ok: false, error: 'outcome 只能是 done 或 blocked' }
  const text = clip(summary || '', 400)
  if (!text) return { ok: false, error: 'receipt 需要 summary，写清实际做了什么或卡在哪' }
  const rt = store.loadRuntime()
  const item = (rt.items || []).find((x) => x && x.id === id)
  if (!item) return { ok: false, error: '没有找到这张工作单' }
  if (item.status !== 'queued') return { ok: false, error: `工作单已是 ${item.status}，不重复回执` }
  item.status = outcome
  item.completedAt = now
  item.receiptSummary = text
  rt.updatedAt = now
  store.saveRuntime(rt)
  store.appendAudit({ type: 'runtime_work_receipt', workId: id, taskId: item.taskId, kind: item.kind, outcome, summary: text })
  try {
    const task = store.loadTasks().find((t) => t.id === item.taskId)
    if (task && task.activeWorkId === id) {
      const handledKinds = item.kind === 'resume' || item.kind === 'verification_fix'
      if (outcome === 'blocked' && handledKinds && (task.status === 'doing' || task.status === 'paused')) {
        // 续派/验收修复失败不能把任务留在 doing 假在跑；即使模型已先改 paused，也必须延后 nextCheckAt，否则探针 met 会每 tick 立刻复发。
        const everyMs = within(task.resumeEveryMinutes, 5, 10080, 60) * 60000
        const retryAt = now + Math.max(5 * 60000, Math.min(everyMs, 60 * 60000))
        const patch = { resumeNextCheckAt: retryAt, activeWorkId: '' }
        if (task.status === 'doing') {
          Object.assign(patch, {
            status: 'paused', nextStep: (item.kind === 'verification_fix' ? '修复受阻：' : '续派受阻：') + clip(text, 160),
            resumedBy: '', resumedAt: 0,
          })
          if (item.kind === 'resume') patch.resumeCheckNote = clip(text, 280)
        }
        patchRuntimeTask(store, task.id, patch, { touch: task.status === 'doing', at: now })
        store.appendAudit({ type: item.kind === 'verification_fix' ? 'runtime_verification_reverted' : 'runtime_resume_reverted', taskId: task.id, workId: id, summary: text, retryAt, alreadyPaused: task.status === 'paused' })
      } else {
        patchRuntimeTask(store, task.id, { activeWorkId: '' }, { touch: false })
      }
    }
  } catch (e) {
    // 回执已成功落盘，任务清理失败不应伪报回执失败，但必须留痕，人工/下轮可恢复。
    store.appendAudit({ type: 'runtime_work_cleanup_error', workId: id, taskId: item.taskId, error: String(e?.message || e).slice(0, 160) })
  }
  return { ok: true, item }
}

export function listOpenWorkItems(store) {
  return (store.loadRuntime().items || []).filter((x) => x && x.status === 'queued')
}
