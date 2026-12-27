// 每晚维护编排回归：单飞后台执行、E5/复盘/主动建议合并、保守复盘、补跑窗口、派活结果优先。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createEngine } from '../lib/engine.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-maintenance-'))
const store = createStore(dir)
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
    assert.deepEqual(list[1].params.checks, { pending: true, jobs: false, board: true })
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

console.log(`${passed} maintenance checks passed`)
fs.rmSync(dir, { recursive: true, force: true })
