import './isolate-env.mjs'
// v3: 定时唤醒（patrol）唤醒大总管会话；watch / social 等来源触发器已删（交给 agent）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createEngine } from '../lib/engine.js'
import { sanitizeWatch, isWatchDue, watchFrequencyLabel, proposalSim } from '../lib/watch.js'
import { buildInitialWatchPrompt } from '../lib/proactive.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-patrol-'))
const store = createStore(dir)
const calls = { prompt: [] }
const ctx = {
  get(name) {
    if (name === 'sessionController') return { commands: { prompt: async (req, meta) => { calls.prompt.push({ ...req, meta }) } } }
    return undefined
  },
}
const engine = createEngine({ ctx, store })
const settings = store.loadSettings()
settings.llm.enabled = false
settings.channels.sessionId = 'session-bound'
store.saveSettings(settings)

let passed = 0
async function ok(name, fn) { try { await fn(); passed += 1; console.log('ok -', name) } catch (e) { console.error('FAIL -', name, '\n ', e.message); process.exitCode = 1 } }

await ok('deliverToSession times out when session command prompt hangs (no permanent lock)', async () => {
  const savedGet = ctx.get
  const prevEnv = process.env.DAZONGGUAN_DELIVER_TIMEOUT_MS
  process.env.DAZONGGUAN_DELIVER_TIMEOUT_MS = '30'
  ctx.get = (name) => (name === 'sessionController' ? { commands: { prompt: () => new Promise(() => {}) } } : undefined)
  const keepAlive = setTimeout(() => {}, 2000) // timeout timer is unref'ed; keep loop alive for test
  try {
    const t0 = Date.now()
    await assert.rejects(() => engine.deliverToSession('session-bound', 'hang'), /超时/)
    assert.ok(Date.now() - t0 < 2000)
  } finally {
    clearTimeout(keepAlive)
    ctx.get = savedGet
    if (prevEnv === undefined) delete process.env.DAZONGGUAN_DELIVER_TIMEOUT_MS; else process.env.DAZONGGUAN_DELIVER_TIMEOUT_MS = prevEnv
  }
})

await ok('schedule patrol trigger wakes the owner session with a patrol prompt', async () => {
  const t = { id: 'T-patrol', name: '心跳巡检', kind: 'schedule', schedule: { type: 'interval', minutes: 60 }, params: { patrol: true }, action: 'A1', level: 'L1', enabled: true }
  const r = await engine.runTrigger(t, { manual: true })
  assert.match(r.summary, /已唤醒大总管/)
  assert.equal(calls.prompt.length, 1)
  assert.equal(calls.prompt[0].sessionId, 'session-bound')
  const text = calls.prompt[0].content[0].text
  assert.ok(text.includes('主动巡检'))
  assert.ok(text.includes('dazongguan_dispatch'))
})

await ok('watch / social source trigger kinds are no longer handled (delegated to agent)', async () => {
  const r = await engine.runTrigger({ id: 'T-watch-ai', name: 'watch', kind: 'watch', params: { keywords: ['AI'] }, action: 'A0', level: 'L1' }, { manual: true })
  assert.match(r.summary, /未知触发类型/)
  const r2 = await engine.runTrigger({ id: 'T-social', name: 'social', kind: 'social', params: {}, action: 'A0', level: 'L1' }, { manual: true })
  assert.match(r2.summary, /未知触发类型/)
})

await ok('pending-session check does not throw without a session service', async () => {
  const t = { id: 'E6', name: '会话卡在等确认', kind: 'task', params: { watch: 'pending' }, action: 'A0', level: 'L1', enabled: true }
  const r = await engine.runTrigger(t, { manual: true })
  assert.match(r.summary, /任务巡检/)
})

await ok('sanitizeWatch: defaults, validation and update keeps history', async () => {
  const w = sanitizeWatch({ topic: ' 内存 SSD 价格 ', sources: ' 京东 / 淘宝 / 闲鱼 ', frequency: 'bad', at: '9:5', weekday: 99, origin: 'unknown' }, {})
  assert.equal(w.topic, '内存 SSD 价格')
  assert.equal(w.sources, '京东 / 淘宝 / 闲鱼')
  assert.equal(w.frequency, 'daily')
  assert.equal(w.at, '09:00')
  assert.equal(w.weekday, 7)
  assert.equal(w.origin, 'chat')
  assert.equal(w.enabled, true)
  assert.match(w.id, /^w:[a-f0-9]{10}$/)
  assert.match(w.condition, /实质新变化/)

  const saved = { ...w, createdAt: 1000, lastCheckedAt: 2000, lastQueuedAt: 3000, lastResult: '上次结果', lastResultAt: 2000, lastWorthTelling: true, lastWorthDoing: true, lastTaskId: 'task-x' }
  const upd = sanitizeWatch({ id: w.id, enabled: false, topic: '内存 / SSD 价格' }, saved)
  assert.equal(upd.id, w.id)
  assert.equal(upd.enabled, false)
  assert.equal(upd.topic, '内存 / SSD 价格')
  assert.equal(upd.sources, saved.sources)
  assert.equal(upd.frequency, saved.frequency)
  assert.equal(upd.createdAt, 1000)
  assert.equal(upd.lastCheckedAt, 2000)
  assert.equal(upd.lastQueuedAt, 3000)
  assert.equal(upd.lastResult, '上次结果')
  assert.equal(upd.lastWorthTelling, true)
  assert.equal(upd.lastWorthDoing, true)
  assert.equal(upd.lastTaskId, 'task-x')
})

await ok('isWatchDue: daily at 09:00 only after schedule; queue/check prevents same-cycle duplicates', async () => {
  const t = (h, m, day = 24) => new Date(2026, 11, day, h, m, 0, 0).getTime() // 本地时间；2026-12-24 周四
  const w = sanitizeWatch({ topic: '内存价格', sources: '京东', frequency: 'daily', at: '09:00' }, {})
  w.createdAt = t(10, 0)
  assert.equal(watchFrequencyLabel(w), '每天 09:00')
  assert.equal(isWatchDue(w, t(23, 0)), false, 'created after today schedule; next due tomorrow')
  assert.equal(isWatchDue(w, t(8, 59, 25)), false, 'before tomorrow 09:00')
  assert.equal(isWatchDue(w, t(9, 1, 25)), true, 'tomorrow schedule has passed')
  w.lastQueuedAt = t(9, 1, 25)
  assert.equal(isWatchDue(w, t(15, 0, 25)), false, 'already queued this cycle')
  assert.equal(isWatchDue(w, t(9, 1, 26)), true, 'next day time arrives')
  w.lastCheckedAt = t(9, 1, 26)
  assert.equal(isWatchDue(w, t(10, 0, 26)), false, 'checked this cycle')
  w.enabled = false
  assert.equal(isWatchDue(w, t(9, 5, 27)), false, 'paused watch is not due')
})

await ok('isWatchDue: hourly (>=1h) and weekly (weekday) frequencies', async () => {
  const t = (h, m, day = 24) => new Date(2026, 11, day, h, m, 0, 0).getTime()
  const hw = sanitizeWatch({ topic: '价格', sources: '京东', frequency: 'hourly' }, {})
  hw.createdAt = t(10, 0)
  assert.equal(isWatchDue(hw, t(10, 55)), false)
  assert.equal(isWatchDue(hw, t(11, 0)), true)
  hw.lastQueuedAt = t(11, 0)
  assert.equal(isWatchDue(hw, t(11, 30)), false)

  // 周四(4) 09:00 每周
  const ww = sanitizeWatch({ topic: 'H3 版本', sources: '官方仓库', frequency: 'weekly', weekday: 4, at: '09:00' }, {})
  ww.createdAt = t(8, 0, 23) // 周三 08:00
  assert.equal(watchFrequencyLabel(ww), '每周四 09:00')
  assert.equal(isWatchDue(ww, t(9, 1, 24)), true, 'Thursday 09:00 is due')
  ww.lastCheckedAt = t(9, 1, 24)
  assert.equal(isWatchDue(ww, t(9, 1, 30)), false, 'next Thursday not yet')
  assert.equal(isWatchDue(ww, t(9, 1, 31)), true, 'next Thursday due')
})

await ok('proposalSim flags near-duplicate suggestion titles', async () => {
  assert.ok(proposalSim('整理内存与 SSD 比价清单', '整理内存和 SSD 比价清单') > 0.6)
  assert.ok(proposalSim('整理内存比价清单', '跟进 get-money 交易异常重启') < 0.2)
  assert.equal(proposalSim('', ''), 1)
})

await ok('N10 watch-init and suggestion prompts both carry plain-language field/conversation guides', () => {
  const ip = buildInitialWatchPrompt({ userLines: ['关注 16GB 内存价格'], urlHosts: ['jd.com'], ledgerItems: [{ title: '内存价格', summary: '持续比价' }], habits: [{ statement: '先看结论' }] })
  assert.ok(ip.includes('【说人话 · 写进界面的字也必须遵守】'))
  assert.ok(ip.includes('白话写关注什么') && ip.includes('白话一句') && ip.includes('正例') && ip.includes('自检'))
  const sp = engine.proactive.suggestionPrompt([{ id: 'sg:tone', title: '给电脑补一份内存比价', why: '内存可能有低价', evidence: '关注项：内存价格', nextStep: '对比三家价格', status: 'pending' }], 'ask')
  assert.ok(sp.includes('【说人话 · 必须遵守】') && sp.includes('【说人话 · 写进界面的字也必须遵守】'))
})

await ok('watch config: fractional weekday rounds, updating a missing id errors instead of creating', async () => {
  const w = sanitizeWatch({ topic: '测试', sources: '官网', weekday: 1.5 }, {})
  assert.equal(w.weekday, 2)
  assert.throws(() => engine.proactive.saveWatch({ id: 'w:not-found', topic: '测试', sources: '官网' }), /没有找到这个关注项/)
})

await ok('rollbackQueuedWatches restores fields of a reused unfinished check task after failed delivery', async () => {
  const now = new Date(2026, 11, 24, 17, 0).getTime()
  const prevW = store.loadWatches(); const prevT = store.loadTasks()
  try {
    const w = sanitizeWatch({ id: 'w:reuse-rollback', topic: '回滚测试关注', sources: '官网', frequency: 'daily', at: '09:00' }, {})
    w.createdAt = now - 2 * 86400000; w.lastQueuedAt = 0; w.lastTaskId = ''
    store.saveWatches({ version: 1, seeded: true, items: [w] })
    const old = { id: 'task-watch-w:reuse-rollback-old', title: '旧查看任务', status: 'waiting', source: 'watch-check', watchId: w.id, agent: 'opencode', nextStep: '旧下一步', notes: '旧备注', createdAt: now - 86400000, updatedAt: now - 1000 }
    store.saveTasks([old])
    const q = engine.proactive.queueDueWatches(now)
    assert.equal(q.length, 1); assert.equal(q[0].reused, true)
    let cur = store.loadTasks().find((t) => t.id === old.id)
    assert.equal(cur.status, 'doing'); assert.ok(cur.notes.includes('去哪看'))
    engine.proactive.rollbackQueuedWatches(q)
    cur = store.loadTasks().find((t) => t.id === old.id)
    assert.equal(cur.status, 'waiting'); assert.equal(cur.title, old.title); assert.equal(cur.agent, 'opencode'); assert.equal(cur.nextStep, '旧下一步'); assert.equal(cur.notes, '旧备注'); assert.equal(cur.updatedAt, old.updatedAt)
    const afterW = store.loadWatches().items.find((x) => x.id === w.id)
    assert.equal(afterW.lastQueuedAt, 0); assert.equal(afterW.lastTaskId, '')
  } finally {
    store.saveTasks(prevT); store.saveWatches(prevW)
  }
})

await ok('rollbackQueuedWatches keeps a newly created task that was edited before rollback, but removes untouched new task', async () => {
  const now = new Date(2026, 11, 25, 17, 0).getTime()
  const prevW = store.loadWatches(); const prevT = store.loadTasks()
  try {
    const w = sanitizeWatch({ id: 'w:new-edit', topic: '新建任务被人工改', sources: '官网', frequency: 'daily', at: '09:00' }, {})
    w.createdAt = now - 2 * 86400000; w.lastQueuedAt = 0; w.lastTaskId = ''
    store.saveWatches({ version: 1, seeded: true, items: [w] }); store.saveTasks([])
    const q = engine.proactive.queueDueWatches(now)
    assert.equal(q.length, 1); assert.ok(q[0].createdTask)
    const taskId = q[0].taskId
    store.upsertTask({ id: taskId, title: '老板期间改了标题', status: 'waiting', notes: '别删这个任务' })
    engine.proactive.rollbackQueuedWatches(q)
    const cur = store.loadTasks().find((t) => t.id === taskId)
    assert.ok(cur, 'edited new task survives rollback'); assert.equal(cur.title, '老板期间改了标题'); assert.equal(cur.status, 'waiting'); assert.equal(cur.notes, '别删这个任务')

    const w2 = sanitizeWatch({ id: 'w:new-pristine', topic: '新建未改任务', sources: '官网', frequency: 'daily', at: '09:00' }, {})
    w2.createdAt = now - 2 * 86400000; w2.lastQueuedAt = 0; w2.lastTaskId = ''
    store.saveWatches({ version: 1, seeded: true, items: [w2] }); store.saveTasks([])
    const q2 = engine.proactive.queueDueWatches(now)
    engine.proactive.rollbackQueuedWatches(q2)
    assert.equal(store.loadTasks().some((t) => t.id === q2[0].taskId), false, 'untouched new task removed')
  } finally {
    store.saveTasks(prevT); store.saveWatches(prevW)
  }
})

fs.rmSync(dir, { recursive: true, force: true })
console.log(`\n${passed} watch checks passed`)
