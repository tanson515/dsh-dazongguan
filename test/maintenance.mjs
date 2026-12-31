import './isolate-env.mjs'
// 每晚维护编排回归：单飞后台执行、E5/复盘/主动建议合并、保守复盘、补跑窗口、派活结果优先。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createEngine } from '../lib/engine.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-maintenance-'))
const store = createStore(dir)
// 让依赖引擎 tick 的维护/洞察测试不受真实凌晨 03:00–03:59 任务盘点窗口影响（与功能无关，只做时间隔离）。
function localToday() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
function noNightlyWindow(st) { try { st.saveState({ ...st.loadState(), nightlyReconcile: { date: localToday(), status: 'done' } }) } catch { /* ignore */ } }
let fakeLlm = null
let prompts = []
const ctx = {
  get(name) {
    if (name === 'llm' && fakeLlm) return fakeLlm
    if (name === 'sessionController') return {
      async prompt(req) { prompts.push(req); return { accepted: true } },
      async create() { return { sessionId: 'session-test' } },
      async list() { return { items: [] } },
      async state() { return { running: false, pendingInput: [] } },
    }
    if (name === 'credentials') return { async resolve() { return { value: 'x' } }, async describe() { return { configured: true } }, async set() {} }
    return undefined
  },
}
const engine = createEngine({ ctx, store })
const s0 = store.loadSettings()
s0.enabled = true
s0.onboardingDone = true
s0.onboardingStage = 'ready'
s0.channels.sessionId = 'session-bound'
s0.channels.windowsToast = false
s0.channels.notifyWebhook = ''
s0.channels.imWebhook = ''
s0.llm = { ...s0.llm, enabled: true, provider: 'fake', model: 'fake', dailyBudget: 0 }
s0.experience = { ...s0.experience, enabled: true, autoWrite: true, writeTarget: 'off', dailyReviewCards: 2, maxCards: 5, maxInjectionChars: 2000, perCardChars: 400 }
s0.discovery = { ...s0.discovery, enabled: false }
s0.maintenance = { enabled: true, at: '04:00', insight: false, experience: true, discovery: false }
store.saveSettings(s0)
store.saveTriggers([])
const origNow = Date.now
const origFetch = globalThis.fetch
let passed = 0
async function ok(name, fn) { try { await fn(); passed += 1; console.log('ok -', name) } catch (e) { console.error('FAIL -', name, '\n ', e.message); process.exitCode = 1 } finally { Date.now = origNow; globalThis.fetch = origFetch } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitIdle(ms = 4000) {
  const end = origNow() + ms
  for (;;) {
    const st = store.loadMaintenance()
    if (!['running'].includes(st.status) || origNow() > end) return st
    await sleep(20)
  }
}
function fakeCardLlm() {
  return { async *stream() { yield { type: 'text-delta', text: JSON.stringify({ cards: [{ taskId: 'task-m1', title: '维护测试经验', cue: '合并定时任务时', lesson: '先确认事件触发路径独立，再合并低频任务', evidence: '测试任务结果', confidence: 'high', tags: ['maintenance'] }] }) }; yield { type: 'finish', reason: { kind: 'stop' } } } }
}

await ok('nightly maintenance runs stages in one background job, once per day, without awaiting tick', async () => {
  fakeLlm = fakeCardLlm()
  prompts = []
  store.upsertTask({ id: 'task-m1', title: '维护测试任务', status: 'done', source: 'user', agent: '大总管', notes: '完成并通过检查', updatedAt: Date.now(), resultSummary: '通过' })
  const fixed = new Date(2026, 11, 27, 4, 0, 5).getTime()
  Date.now = () => fixed
  const r = await engine.tick()
  assert.equal(r.skipped, undefined)
  const st = await waitIdle()
  assert.equal(st.status, 'done')
  assert.equal(st.date, '2026-12-27')
  assert.equal(st.stages.insight.status, 'skipped')
  assert.equal(st.stages.experience.status, 'done')
  assert.equal(st.stages.discovery.status, 'skipped')
  const ex = engine.experience.getStatus()
  assert.ok((ex.recentCards || []).some((c) => c.title === '维护测试经验'))
  const audit = store.loadAudit(100)
  assert.ok(audit.some((a) => a.type === 'maintenance_started'))
  assert.ok(audit.some((a) => a.type === 'maintenance_finished'))
  const before = prompts.length
  Date.now = () => fixed + 60 * 60000
  await engine.tick()
  await waitIdle()
  assert.equal(prompts.length, before, 'same-day second tick must not rerun or re-notify')
})

await ok('experience conservative mode skips tasks flagged reviewNeeded (reconcile not confirmed)', async () => {
  fakeLlm = fakeCardLlm()
  store.saveTriggers([])
  const tasks = store.loadTasks().map((t) => ({ ...t, archived: true }))
  store.saveTasks(tasks)
  store.upsertTask({ id: 'task-m2', title: '待核对任务', status: 'done', reviewNeeded: true, notes: '状态可能有误', updatedAt: Date.now() })
  let calls = 0
  fakeLlm = { async *stream() { calls += 1; yield { type: 'text-delta', text: '{"cards":[]}' }; yield { type: 'finish', reason: { kind: 'stop' } } } }
  const r = await engine.experience.reviewNow({ force: true, manual: true, conservative: true, now: Date.now() })
  assert.equal(calls, 0)
  assert.notEqual(r.ok, false)
})

await ok('catch-up only within 8 hours after maintenance time', async () => {
  store.saveMaintenance({ date: '', status: 'idle', startedAt: 0, finishedAt: 0, stages: {}, error: '' })
  const fixed = new Date(2026, 11, 27, 13, 0, 5).getTime()
  Date.now = () => fixed
  await engine.tick()
  await sleep(30)
  assert.equal(store.loadMaintenance().status, 'idle', '13:00 is past the 04:00+8h catch-up window')
})

await ok('agent-mesh result notice is handled before maintenance starts in the same ready tick', async () => {
  store.saveMaintenance({ date: '', status: 'idle', startedAt: 0, finishedAt: 0, stages: {}, error: '' })
  store.upsertTask({ id: 'task-mesh-order', title: '派活结果优先测试', status: 'doing', source: 'dispatch', agent: 'opencode', meshTaskId: 'mesh-order-1', trackedDone: false, notified: false, updatedAt: Date.now() })
  globalThis.fetch = async (url) => {
    if (String(url).includes('/tasks/mesh-order-1')) return new Response(JSON.stringify({ taskId: 'mesh-order-1', status: 'done', result: { text: '已完成测试' } }), { status: 200, headers: { 'content-type': 'application/json' } })
    return new Response('ok', { status: 200 })
  }
  const fixed = new Date(2026, 11, 28, 4, 1, 0).getTime()
  Date.now = () => fixed
  const beforePrompts = prompts.length
  await engine.tick()
  assert.ok(prompts.slice(beforePrompts).some((p) => (p.content?.[0]?.text || '').includes('任务有结果了')), 'dispatch result message delivered')
  const audit = store.loadAudit(100).reverse()
  const iDispatch = audit.findIndex((a) => a.type === 'dispatch_notified' && (a.tasks || []).includes('mesh-order-1'))
  const iMaint = audit.findLastIndex((a) => a.type === 'maintenance_started')
  assert.ok(iDispatch >= 0, 'dispatch_notified audit recorded')
  assert.ok(iMaint > iDispatch, 'dispatch result must be handled before the nightly maintenance background job starts')
  await waitIdle()
})

await ok('legacy E5/E6/E7/E9 triggers migrate to E2 + merged E6 patrol without losing disabled sub-checks', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-migrate-'))
  try {
    const st = createStore(d)
    st.saveTriggers([
      { id: 'E2', name: '心跳巡检', kind: 'schedule', schedule: { type: 'interval', minutes: 60 }, action: 'A1', level: 'L1', enabled: true, builtin: true },
      { id: 'E5', name: '了解你', kind: 'session', schedule: { type: 'interval', minutes: 360 }, action: 'A1', level: 'L1', enabled: true, builtin: true },
      { id: 'E6', name: '会话卡在等确认', kind: 'task', schedule: { type: 'interval', minutes: 5 }, params: { watch: 'pending' }, action: 'A1', level: 'L1', enabled: true, builtin: true },
      { id: 'E7', name: '任务完成/失败', kind: 'task', schedule: { type: 'interval', minutes: 5 }, params: { watch: 'jobs' }, action: 'A1', level: 'L1', enabled: false, builtin: true },
      { id: 'E9', name: '任务看板巡检', kind: 'task', schedule: { type: 'interval', minutes: 5 }, params: { watch: 'board' }, action: 'A1', level: 'L1', enabled: true, builtin: true },
    ])
    const list = st.loadTriggers()
    assert.deepEqual(list.map((x) => x.id), ['E2', 'E6'])
    assert.equal(list[1].name, '任务与会话巡检')
    assert.equal(list[1].params.watch, 'all')
    assert.deepEqual(list[1].params.checks, { discovery: true, pending: true, jobs: false, board: true, progress: true })
    assert.equal(st.loadSettings().maintenance.enabled, true, 'new maintenance setting defaults on when legacy settings file has no maintenance key')
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

await ok('maintenance runs the insight stage and skips experience when insight job is not ready', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-maint-insight-'))
  try {
    const st = createStore(d)
    const cf = { get(name) { if (name === 'llm') return null; if (name === 'sessionController') return { async prompt() { return { accepted: true } }, async create() { return { sessionId: 's' } }, async list() { return { items: [] } }, async state() { return { running: false, pendingInput: [] } } }; return undefined } }
    const en = createEngine({ ctx: cf, store: st })
    const s = st.loadSettings(); s.onboardingDone = true; s.onboardingStage = 'ready'; s.channels.sessionId = 's'; s.sources = { ...s.sources, session: false }; s.maintenance = { enabled: true, at: '04:00', insight: true, experience: false, discovery: false }; s.experience = { ...s.experience, writeTarget: 'off' }; st.saveSettings(s); st.saveTriggers([])
    const fixed = new Date(2026, 11, 27, 4, 2, 0).getTime()
    Date.now = () => fixed
    await en.tick()
    const end = origNow() + 3000
    let ms = st.loadMaintenance()
    while (ms.status === 'running' && origNow() < end) { await sleep(20); ms = st.loadMaintenance() }
    assert.equal(ms.status, 'done')
    assert.equal(ms.stages.insight.status, 'done')
    assert.equal(ms.stages.experience.status, 'skipped')
    assert.equal(ms.stages.discovery.status, 'skipped')
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

await ok('autoWrite=false disables automatic nightly experience review (manual review remains separate)', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-maint-autowrite-'))
  try {
    const st = createStore(d)
    let calls = 0
    const fake = { async *stream() { calls += 1; yield { type: 'text-delta', text: '{"cards":[]}' }; yield { type: 'finish', reason: { kind: 'stop' } } } }
    const cf = { get(name) { if (name === 'llm') return fake; if (name === 'sessionController') return { async prompt() { return { accepted: true } }, async create() { return { sessionId: 's' } }, async list() { return { items: [] } }, async state() { return { running: false, pendingInput: [] } } }; return undefined } }
    const en = createEngine({ ctx: cf, store: st })
    const s = st.loadSettings(); s.onboardingDone = true; s.onboardingStage = 'ready'; s.channels.sessionId = 's'; s.llm = { ...s.llm, enabled: true, provider: 'fake', model: 'fake' }; s.source = s.source; s.sources = { ...s.sources, session: false }; s.experience = { ...s.experience, enabled: true, autoWrite: false, writeTarget: 'off' }; s.maintenance = { enabled: true, at: '04:00', insight: false, experience: true, discovery: false }; st.saveSettings(s); st.saveTriggers([])
    st.upsertTask({ id: 'task-aw', title: '关闭自动复盘测试', status: 'done', notes: '完成', updatedAt: Date.now() })
    Date.now = () => new Date(2026, 11, 27, 4, 5, 0).getTime()
    await en.tick()
    const end = origNow() + 3000
    let ms = st.loadMaintenance()
    while (ms.status === 'running' && origNow() < end) { await sleep(20); ms = st.loadMaintenance() }
    assert.equal(ms.status, 'done')
    assert.equal(ms.stages.experience.status, 'skipped')
    assert.equal(ms.stages.experience.reason, 'auto-write-off')
    assert.equal(calls, 0)
    const manual = await en.experience.reviewNow({ force: true, manual: true, now: Date.parse('2026-12-27T04:06:00+08:00') })
    assert.equal(manual.ok, true)
    assert.equal(calls, 1)
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

await ok('catch-up window works across midnight when start time is late (23:00, started next day 00:30)', async () => {
  store.saveMaintenance({ date: '', status: 'idle', startedAt: 0, finishedAt: 0, stages: {}, error: '' })
  store.saveSettings({ maintenance: { ...store.loadSettings().maintenance, enabled: true, at: '23:00', insight: false, experience: false, discovery: false } })
  const fixed = new Date(2026, 11, 29, 0, 30, 0).getTime()
  Date.now = () => fixed
  await engine.tick()
  const st = await waitIdle()
  assert.equal(st.date, '2026-12-28', 'run belongs to the scheduled date before midnight')
  assert.equal(st.status, 'done')
  await sleep(20)
})

await ok('manual maintenance is blocked during nightly reconciliation window (due/active), not only active', async () => {
  store.saveSettings({ maintenance: { ...store.loadSettings().maintenance, enabled: true, at: '04:00' } })
  store.saveState({ ...store.loadState(), nightlyReconcile: { date: '2026-12-30', status: 'requested', requestedAt: Date.now(), requestedBy: 'manual' } })
  const fixed = new Date(2026, 11, 30, 3, 30, 0).getTime()
  Date.now = () => fixed
  const r = await engine.runMaintenanceNow()
  assert.equal(r.ok, false)
  assert.equal(r.skipped, 'reconcile-active')
})

await ok('manual maintenance returns immediately after starting background job; disabling master stops later stages', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-maint-stop-'))
  try {
    const st = createStore(d)
    let calls = 0
    let en = null
    const fake = { async *stream() {
      calls += 1
      if (calls === 1) {
        const s = st.loadSettings(); s.enabled = false; st.saveSettings(s)
        yield { type: 'text-delta', text: JSON.stringify({ cards: [], reply: '' }) }
      } else yield { type: 'text-delta', text: '' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
    const cf = { get(name) { if (name === 'llm') return fake; if (name === 'sessionController') return { async prompt() { return { accepted: true } }, async create() { return { sessionId: 's' } }, async list() { return { items: [] } }, async state() { return { running: false, pendingInput: [] } } }; return undefined } }
    en = createEngine({ ctx: cf, store: st })
    const s = st.loadSettings(); s.onboardingDone = true; s.onboardingStage = 'ready'; s.channels.sessionId = 's'; s.llm = { ...s.llm, enabled: true, provider: 'fake', model: 'fake' }; s.sources = { ...s.sources, session: false }; s.experience = { ...s.experience, enabled: true, autoWrite: true, writeTarget: 'off' }; s.discovery = { ...s.discovery, enabled: true }; s.maintenance = { enabled: false, at: '04:00', insight: false, experience: true, discovery: true }; st.saveSettings(s); st.saveTriggers([])
    st.upsertTask({ id: 'task-stop', title: '运行中关闭总开关测试', status: 'done', notes: '完成', updatedAt: Date.now() })
    noNightlyWindow(st)
    const r = await en.runMaintenanceNow()
    assert.equal(r.started, true, 'RPC-style call returns after scheduling, not after full maintenance')
    assert.equal(st.loadMaintenance().status, 'running')
    const end = origNow() + 3000
    let ms = st.loadMaintenance()
    while (ms.status === 'running' && origNow() < end) { await sleep(20); ms = st.loadMaintenance() }
    assert.equal(ms.stages.experience.status, 'done')
    assert.equal(ms.stages.discovery.status, 'skipped')
    assert.equal(ms.stages.discovery.reason, 'master-disabled')
    assert.equal(ms.status, 'partial')
    assert.equal(calls, 1, 'discovery LLM must not be called after master switch was turned off')
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

await ok('missing agent-mesh skips dispatch tracking without fetch or repeated failure logs', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-maint-nomesh-'))
  try {
    const st = createStore(d)
    let fetchCalls = 0
    globalThis.fetch = async () => { fetchCalls += 1; throw new Error('must not fetch when mesh unavailable') }
    const toolDeps = {
      status: () => ({ sharedMemory: { available: true }, mesh: { available: false, state: 'unavailable' } }),
      isAvailable: (key) => key !== 'mesh',
      isDisposed: () => false,
      start: async () => {},
    }
    const cf = { get(name) { if (name === 'sessionController') return { async prompt() { return { accepted: true } }, async create() { return { sessionId: 's' } }, async list() { return { items: [] } }, async state() { return { running: false, pendingInput: [] } } }; return undefined } }
    const en = createEngine({ ctx: cf, store: st, toolDeps })
    st.upsertTask({ id: 'task-no-mesh', title: '缺 mesh 派活任务', status: 'doing', source: 'dispatch', agent: 'opencode', meshTaskId: 't_missing', trackedDone: false, notified: false, updatedAt: Date.now() })
    const before = st.loadAudit(50).length
    const r = await en.trackDispatchTasks(Date.now())
    assert.equal(r.skipped, 'mesh-unavailable')
    assert.equal(fetchCalls, 0)
    const after = st.loadAudit(50).length
    assert.equal(after, before, 'no error log spam when mesh is missing')
    assert.ok(st.loadAudit(50).every((a) => a.type !== 'mesh_track_error'))
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

await ok('scheduled discovery bypasses only the interval, still respects reject-pause and unchanged-input skip', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-maint-discovery-'))
  try {
    const st = createStore(d)
    let llmCalls = 0
    const fake = { async *stream() { llmCalls += 1; yield { type: 'text-delta', text: '' }; yield { type: 'finish', reason: { kind: 'stop' } } } }
    const cf = { get(name) { if (name === 'llm') return fake; if (name === 'sessionController') return { async prompt() { return { accepted: true } }, async create() { return { sessionId: 's' } }, async list() { return { items: [] } }, async state() { return { running: false, pendingInput: [] } } }; return undefined } }
    const en = createEngine({ ctx: cf, store: st })
    const s = st.loadSettings(); s.onboardingDone = true; s.onboardingStage = 'ready'; s.channels.sessionId = 's'; s.llm = { ...s.llm, enabled: true, provider: 'fake', model: 'fake' }; s.discovery = { enabled: true, hours: 24, mode: 'ask' }; st.saveSettings(s); st.saveTriggers([])
    const now = new Date(2026, 11, 27, 4, 0, 0).getTime()
    const sg = st.loadSuggestions(); Object.assign(sg, { items: [], lastRunAt: 0, lastRunStatus: '', lastPromptHash: '', pausedUntil: now + 7 * 86400000, rejectStreak: 0 }); st.saveSuggestions(sg)
    const paused = await en.proactive.maybeRunDiscovery(now, { scheduled: true })
    assert.equal(paused.skipped, 'reject-pause')
    assert.equal(llmCalls, 0, 'nightly scheduled discovery must respect the reject pause')
    const sg2 = st.loadSuggestions(); sg2.pausedUntil = 0; st.saveSuggestions(sg2)
    const r1 = await en.proactive.maybeRunDiscovery(now, { scheduled: true })
    assert.equal(r1.ok, true)
    assert.equal(llmCalls, 1, 'scheduled mode still runs when interval has not elapsed but data is new')
    const r2 = await en.proactive.maybeRunDiscovery(now + 60 * 1000, { scheduled: true })
    assert.equal(r2.skipped, 'unchanged')
    assert.equal(llmCalls, 1, 'unchanged input must skip LLM even in nightly scheduled mode')
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

await ok('nightly maintenance retries a failed stage inside the catch-up window, honors backoff, and stops after success', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-maint-retry-'))
  const realNow = Date.now
  const base = new Date(2026, 11, 29, 4, 0, 5).getTime()
  try {
    const st = createStore(d)
    let fail = true
    let llmCalls = 0
    const fake = {
      async *stream() {
        llmCalls += 1
        if (fail) { yield { type: 'finish', reason: { kind: 'error', failure: { message: '429 GoUsageLimitError' } } }; return }
        yield { type: 'text-delta', text: JSON.stringify({ cards: [] }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const cf = {
      get(name) {
        if (name === 'llm') return fake
        if (name === 'sessionController') return {
          async prompt() { return { accepted: true } }, async create() { return { sessionId: 's' } },
          async list() { return { items: [] } }, async state() { return { running: false, pendingInput: [] } },
        }
        return undefined
      },
    }
    const en = createEngine({ ctx: cf, store: st })
    const s = st.loadSettings()
    s.enabled = true; s.onboardingDone = true; s.onboardingStage = 'ready'; s.channels.sessionId = 's'; s.channels.windowsToast = false
    s.llm = { ...s.llm, enabled: true, provider: 'fake', model: 'fake' }
    s.maintenance = { enabled: true, at: '04:00', insight: false, experience: true, discovery: false }
    s.experience = { ...s.experience, enabled: true, autoWrite: true, writeTarget: 'off', read: false }
    s.discovery = { enabled: false, hours: 24, mode: 'ask' }
    st.saveSettings(s); st.saveTriggers([])
    st.saveTasks([{ id: 'task-maint-retry', title: '待复盘完成项', status: 'done', source: 'user', agent: '大总管', resultSummary: '做完', updatedAt: base - 60000 }])
    st.saveExperience({ ...st.loadExperience(), lastReviewAt: 0, lastReviewStatus: '', cardsToday: 0, callsToday: 0 })
    let clock = base
    Date.now = () => clock
    const waitFinished = async (want) => {
      for (let i = 0; i < 250; i++) {
        const m = st.loadMaintenance()
        if (m.status !== 'running' && (!want || want(m))) return m
        await sleep(20)
      }
      return st.loadMaintenance()
    }
    await en.tick()
    let m = await waitFinished((x) => x.attempts === 1)
    assert.equal(m.status, 'partial'); assert.equal(m.attempts, 1)
    assert.equal(m.stages.experience.status, 'error')
    assert.equal(m.nextRetryAt, base + 10 * 60000, 'first failure schedules retry in 10 minutes')
    assert.equal(llmCalls, 1)
    clock = base + 5 * 60000
    await en.tick(); await sleep(60)
    m = st.loadMaintenance()
    assert.equal(m.attempts, 1, 'before nextRetryAt must not rerun')
    assert.equal(m.status, 'partial')
    fail = false
    clock = m.nextRetryAt + 1000
    await en.tick()
    m = await waitFinished((x) => x.attempts === 2)
    assert.equal(m.status, 'done'); assert.equal(m.attempts, 2); assert.equal(m.nextRetryAt, 0)
    assert.ok(llmCalls >= 2, 'failed stage was retried and succeeded')
    const audit = st.loadAudit(200)
    assert.ok(audit.some((a) => a.type === 'maintenance_started' && a.attempts === 2))
    assert.ok(audit.some((a) => a.type === 'maintenance_finished' && a.attempts === 2 && a.nextRetryAt === 0))
    clock = m.finishedAt + 20 * 60000
    const callsAfter = llmCalls
    await en.tick(); await sleep(80)
    assert.equal(st.loadMaintenance().attempts, 2, 'successful maintenance is not rerun same day')
    assert.equal(st.loadMaintenance().status, 'done')
    assert.equal(llmCalls, callsAfter)
  } finally { Date.now = realNow; fs.rmSync(d, { recursive: true, force: true }) }
})

await ok('insight job stuck in error auto-resumes remaining work after backoff; future nextRetryAt is respected', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-insight-retry-'))
  try {
    const st = createStore(d)
    const fake = { async *stream() { yield { type: 'text-delta', text: '[]' }; yield { type: 'finish', reason: { kind: 'stop' } } } }
    const cf = {
      get(name) {
        if (name === 'llm') return fake
        if (name === 'sessionController') return { async prompt() { return { accepted: true } }, async create() { return { sessionId: 's' } }, async list() { return { items: [] } }, async state() { return { running: false, pendingInput: [] } } }
        return undefined
      },
    }
    const en = createEngine({ ctx: cf, store: st })
    const s = st.loadSettings()
    s.enabled = true; s.onboardingDone = true; s.onboardingStage = 'ready'; s.channels.sessionId = 's'; s.channels.windowsToast = false
    s.llm = { ...s.llm, enabled: true, provider: 'fake', model: 'fake' }
    s.maintenance = { enabled: false, at: '04:00', insight: false, experience: false, discovery: false }
    s.discovery = { enabled: false, hours: 24, mode: 'ask' }
    st.saveSettings(s); st.saveTriggers([])
    const now0 = Date.now()
    const baseLedger = {
      generatedAt: now0, days: 7, lastScanAt: now0, items: [{ id: 'wi:keep', title: '旧工作项', groups: ['opencode::D:/x'], status: 'done', recentAt: now0 }],
      roster: { generatedAt: now0, agents: [] }, sessions: {}, sessionMeta: {}, resultsSeen: {}, pendingResults: [], newResults: [],
    }
    const jobErr = { status: 'error', phase: 'merge', phase_wrong: undefined, total: 1, done: 1, queue: [], error: '429', retryCount: 0, nextRetryAt: now0 - 1000, failBatches: 3 }
    st.saveLedger({ ...baseLedger, job: jobErr })
    noNightlyWindow(st)
    await en.tick()
    for (let i = 0; i < 200; i++) { if (st.loadLedger().job === null) break; await sleep(20) }
    assert.equal(st.loadLedger().job, null, 'error job resumed, finalized and cleared')
    assert.ok(st.loadAudit(100).some((a) => a.type === 'insight_job_auto_retry' && a.retryCount === 1))
    // 未来 nextRetryAt：不应立刻重试
    st.saveLedger({ ...baseLedger, job: { ...jobErr, retryCount: 1, nextRetryAt: Date.now() + 3600000 } })
    await en.tick(); await sleep(120)
    const job = st.loadLedger().job
    assert.equal(job?.status, 'error')
    assert.equal(st.loadAudit(100).filter((a) => a.type === 'insight_job_auto_retry').length, 1, 'not due → no extra auto retry')
    // 次数用尽：不再重试
    st.saveLedger({ ...baseLedger, job: { ...jobErr, retryCount: 10, nextRetryAt: 0 } })
    await en.tick(); await sleep(120)
    assert.equal(st.loadLedger().job?.status, 'error')
    assert.equal(st.loadAudit(100).filter((a) => a.type === 'insight_job_auto_retry').length, 1, 'exhausted retries stop')
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

await ok('E6 merged patrol includes daytime progress sync sub-check; no change → zero LLM; existing triggers gain progress by default', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-e6-progress-'))
  const prevHome = process.env.DSH_HOME, prevO = process.env.DZG_OPENCODE_DB, prevH = process.env.DZG_HERMES_DB
  process.env.DSH_HOME = path.join(d, 'isolated-dsh'); process.env.DZG_OPENCODE_DB = path.join(d, 'no-opencode.db'); process.env.DZG_HERMES_DB = path.join(d, 'no-hermes.db')
  try {
    const st = createStore(d)
    let llmCalls = 0
    const fake = { async *stream() { llmCalls += 1; yield { type: 'text-delta', text: 'x' }; yield { type: 'finish', reason: { kind: 'stop' } } } }
    const cf = {
      get(name) {
        if (name === 'llm') return fake
        if (name === 'sessionController') return { async prompt() { return { accepted: true } }, async create() { return { sessionId: 's' } }, async list() { return { items: [] } }, async state() { return { running: false, pendingInput: [] } } }
        return undefined
      },
    }
    const en = createEngine({ ctx: cf, store: st })
    const s = st.loadSettings()
    s.enabled = true; s.onboardingDone = true; s.onboardingStage = 'ready'; s.channels.sessionId = 's'; s.channels.windowsToast = false
    s.llm = { ...s.llm, enabled: true, provider: 'fake', model: 'fake' }
    s.maintenance = { enabled: false, at: '04:00', insight: false, experience: false, discovery: false }
    s.discovery = { enabled: false, hours: 24, mode: 'ask' }
    st.saveSettings(s)
    // 旧 E6 只有 pending/jobs/board：加载后应自动补 progress=true
    st.saveTriggers([{ id: 'E6', name: '任务与会话巡检', kind: 'task', schedule: { type: 'interval', minutes: 5 }, params: { watch: 'all', checks: { pending: false, jobs: false, board: false } }, action: 'A1', level: 'L1', enabled: true, builtin: true, cooldownMinutes: 5 }])
    const tl = st.loadTriggers()
    assert.deepEqual(tl[0].params.checks, { discovery: true, pending: false, jobs: false, board: false, progress: true })
    // 只开 progress 子项；真实读取本地会话但游标=now，无新会话 → 零 LLM
    const now0 = Date.now()
    st.saveState({ ...st.loadState(), progressSync: { lastScanAt: now0 + 60000 }, nightlyReconcile: { date: localToday(), status: 'done' } })
    st.saveLedger({ generatedAt: now0, days: 7, lastScanAt: now0 + 60000, items: [], roster: { generatedAt: now0, agents: [] }, sessions: {}, sessionMeta: {} })
    const r = await en.tick()
    assert.equal(r.skipped, undefined)
    const done = st.loadAudit(50).find((a) => a.type === 'trigger_done' && a.triggerId === 'E6')
    assert.ok(done, 'E6 trigger ran')
    assert.match(done.summary, /进展同步/)
    assert.equal(llmCalls, 0, 'unchanged progress sync must not call LLM')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome
    if (prevO === undefined) delete process.env.DZG_OPENCODE_DB; else process.env.DZG_OPENCODE_DB = prevO
    if (prevH === undefined) delete process.env.DZG_HERMES_DB; else process.env.DZG_HERMES_DB = prevH
    fs.rmSync(d, { recursive: true, force: true })
  }
})

await ok('manual maintenance failure outside catch-up window does not promise retry, does not consume auto attempts; legacy partial retries inside window', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-maint-window-'))
  const realNow = Date.now
  try {
    const st = createStore(d)
    let fail = true
    const fake = {
      async *stream() {
        if (fail) { yield { type: 'finish', reason: { kind: 'error', failure: { message: '429 quota' } } }; return }
        yield { type: 'text-delta', text: JSON.stringify({ cards: [] }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const cf = {
      get(name) {
        if (name === 'llm') return fake
        if (name === 'sessionController') return { async prompt() { return { accepted: true } }, async create() { return { sessionId: 's' } }, async list() { return { items: [] } }, async state() { return { running: false, pendingInput: [] } } }
        return undefined
      },
    }
    const en = createEngine({ ctx: cf, store: st })
    const s = st.loadSettings()
    s.enabled = true; s.onboardingDone = true; s.onboardingStage = 'ready'; s.channels.sessionId = 's'; s.channels.windowsToast = false
    s.llm = { ...s.llm, enabled: true, provider: 'fake', model: 'fake' }
    s.maintenance = { enabled: true, at: '04:00', insight: false, experience: true, discovery: false }
    s.experience = { ...s.experience, enabled: true, autoWrite: true, writeTarget: 'off', read: false }
    s.discovery = { enabled: false, hours: 24, mode: 'ask' }
    st.saveSettings(s); st.saveTriggers([])
    st.saveTasks([{ id: 'task-window-retry', title: '窗口测试任务', status: 'done', source: 'user', resultSummary: '做完', updatedAt: new Date(2026, 11, 29, 21, 0, 0).getTime() }])
    st.saveExperience({ ...st.loadExperience(), lastReviewAt: 0, lastReviewStatus: '', cardsToday: 0, callsToday: 0 })
    const waitFinished = async () => { for (let i = 0; i < 250; i++) { const m = st.loadMaintenance(); if (m.status !== 'running') return m; await sleep(20) } return st.loadMaintenance() }
    const clock0 = new Date(2026, 11, 29, 22, 0, 5).getTime()
    let clock = clock0
    Date.now = () => clock
    const r = await en.runMaintenanceNow()
    assert.equal(r.ok, true)
    let m = await waitFinished()
    assert.equal(m.status, 'partial'); assert.equal(m.stages.experience.status, 'error')
    assert.equal(m.attempts, 0, 'manual run must not consume auto retry attempts')
    assert.equal(m.nextRetryAt, 0, 'outside catch-up window must not promise auto retry')
    clock = clock0 + 15 * 60000
    await en.tick(); await sleep(80)
    m = st.loadMaintenance()
    assert.equal(m.status, 'partial'); assert.equal(m.attempts, 0, 'no auto retry outside the catch-up window')
    // 次日 04:00：旧格式 partial（attempts=0、无 nextRetryAt）应在窗口内立即补跑，且手动失败没提前消耗自动重试额度
    const nextDay = new Date(2026, 11, 30, 4, 0, 5).getTime()
    clock = nextDay; Date.now = () => clock
    st.saveMaintenance({ date: '2026-12-30', status: 'partial', startedAt: nextDay - 60000, finishedAt: nextDay - 30000, stages: { experience: { status: 'error' } }, error: '部分阶段失败或超时', attempts: 0, nextRetryAt: 0 })
    fail = false
    await en.tick()
    m = await waitFinished()
    assert.equal(m.status, 'done'); assert.equal(m.attempts, 1, 'legacy partial record retries in-window as the first auto attempt'); assert.equal(m.nextRetryAt, 0)
    assert.ok(st.loadAudit(100).some((a) => a.type === 'maintenance_started' && a.date === '2026-12-30' && a.attempts === 1))
  } finally { Date.now = realNow; fs.rmSync(d, { recursive: true, force: true }) }
})

console.log(`${passed} maintenance checks passed`)
fs.rmSync(dir, { recursive: true, force: true })
