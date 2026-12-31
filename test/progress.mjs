import './isolate-env.mjs'
// 白天增量进展核对（E6 progress）回归：纯函数规则 + 注入假扫描/摘要的主流程（无变化零 LLM、冷却、失败不推进游标、批次上限）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { sessionFingerprint, latestItemActivity, summarizeSessions, parseJsonObjects, summarySemanticFingerprint, sessionUserSignal } from '../lib/insight.js'
import { mergeProgressItems, applyProgressToTasks as rawApplyProgressToTasks, mapItemStatusToTaskStatus, runProgressSync, shouldDeferProgressSummary, PROGRESS_RUNNING_DEBOUNCE_MS, isDshSessionRunning, inheritSessionLinksOnRollover, applyLiveEvidenceToTasks as rawApplyLiveEvidenceToTasks, runLiveEvidenceSync, liveTurnStateOfSession, consumePendingOwner } from '../lib/progress.js'
// 旧进程/实况推进用例默认按 auto 策略验证；manual/observe 策略门控由下方专门的回归用例覆盖（也可传 settings 覆盖默认）。
const AUTO_SETTINGS = { tasks: { defaultAdvancePolicy: 'auto' } }
const applyProgressToTasks = (tasks, items, opts = {}) => rawApplyProgressToTasks(tasks, items, { settings: AUTO_SETTINGS, ...opts })
const applyLiveEvidenceToTasks = (tasks, sessions, now, settings = AUTO_SETTINGS) => rawApplyLiveEvidenceToTasks(tasks, sessions, now, settings)

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok -', name) }
  catch (e) { console.error('FAIL -', name, '\n ', e?.stack || e); process.exitCode = 1 }
}
const T0 = new Date(2026, 11, 28, 10, 0, 0).getTime()
const sess = (id, updatedAt, extra = {}) => ({ key: 'opencode:' + id, agent: 'opencode', id, title: '会话' + id, cwd: 'D:/proj', updatedAt, createdAt: T0, userCount: 2, lastAssistant: 'latest', role: 'dev', ...extra })
const fp = (s) => sessionFingerprint(s)

await ok('status mapping never auto-completes: done maps to review', () => {
  assert.equal(mapItemStatusToTaskStatus('done'), 'review')
  assert.equal(mapItemStatusToTaskStatus('waiting'), 'waiting')
  assert.equal(mapItemStatusToTaskStatus('continue'), 'doing')
  assert.equal(mapItemStatusToTaskStatus(''), 'doing')
})

await ok('progress merge updates existing item and creates an item only for a task explicitly linked to a new session', () => {
  const s1 = sess('s1', T0 + 3600000)
  const s2 = sess('s2', T0 + 7200000, { cwd: 'D:/newproj', title: '新项目' })
  const ledger = {
    items: [{ id: 'wi:abc', title: '旧项', groups: ['opencode::D:/proj'], status: 'continue', agents: ['opencode'], samples: ['旧进展'], nextSteps: ['旧下一步'], recentAt: T0, sessionCount: 1, sessionKeys: ['opencode:s1'], sessionIds: ['s1'], legacy: false, frozen: false }],
    sessionMeta: { 'opencode:s1': { key: s1.key, agent: 'opencode', id: 's1', title: s1.title, cwd: 'D:/proj', updatedAt: T0 } },
    sessions: { 'opencode:s1': { fp: 'old', state: 'continue', doing: '旧', nextStep: '旧下一步', result: '' } },
  }
  const cache = {
    'opencode:s1': { fp: fp(s1), state: 'done', doing: '新进展：已完成验收前准备', result: '准备完毕', nextStep: '等老板验收', updatedAt: s1.updatedAt },
    'opencode:s2': { fp: fp(s2), state: 'continue', doing: '新项目开工', result: '', nextStep: '先写计划', updatedAt: s2.updatedAt },
  }
  const tasks = [
    { id: 'task-insight-abc', insightId: 'wi:abc', title: '旧项', status: 'doing' },
    { id: 'task-new', title: '新项目开工', status: 'doing', sessionId: 's2' },
  ]
  const r = mergeProgressItems(ledger, [s1, s2], cache, T0 + 7200000, { tasks })
  const old = r.ledger.items.find((x) => x.id === 'wi:abc')
  assert.deepEqual(old.sessionKeys, ['opencode:s1'])
  assert.equal(r.ledger.sessionOwner['opencode:s1'], 'wi:abc')
  assert.equal(old.status, 'done', 'single session done → item done')
  assert.equal(old.archiveReady, true)
  assert.equal(old.recentAt, s1.updatedAt)
  assert.ok(old.samples.includes('新进展：已完成验收前准备'))
  assert.equal(old.nextSteps[0], '等老板验收')
  const nu = r.ledger.items.find((x) => x.id !== 'wi:abc')
  assert.equal(nu.title, '新项目开工')
  assert.deepEqual(nu.sessionKeys, ['opencode:s2'])
  assert.equal(r.unlinked.length, 0)
  assert.equal(nu.status, 'continue')
  assert.deepEqual(nu.groups, ['opencode::D:/newproj'])
  assert.equal(nu.sessionCount, 1)
  assert.equal(nu.nextSteps[0], '先写计划')
  assert.equal(r.ledger.sessionMeta['opencode:s2'].cwd, 'D:/newproj')
  assert.equal(r.ledger.lastScanAt, undefined, 'progress merge must not advance night scan cursor')
  assert.equal(r.ledger.resultsSeen, undefined, 'progress merge must not touch results delivery baseline')
})

await ok('progress merge aggregates multi-session item: any continue keeps it doing even if one session done', () => {
  const s1 = sess('s1', T0 + 1000)
  const s2 = sess('s2', T0 + 2000)
  const ledger = {
    items: [{ id: 'wi:m', title: '多项', groups: ['opencode::D:/proj'], status: 'continue', recentAt: T0, sessionKeys: [s1.key, s2.key] }],
    sessionMeta: { 'opencode:s1': { key: s1.key, agent: 'opencode', id: 's1', cwd: 'D:/proj', updatedAt: T0 }, 'opencode:s2': { key: s2.key, agent: 'opencode', id: 's2', cwd: 'D:/proj', updatedAt: s2.updatedAt } },
    sessions: {},
  }
  const cache = {
    'opencode:s1': { fp: fp(s1), state: 'done', doing: '子任务A完成', result: 'A完成', nextStep: '', updatedAt: s1.updatedAt },
    'opencode:s2': { fp: fp(s2), state: 'continue', doing: '子任务B还在做', result: '', nextStep: '继续B', updatedAt: s2.updatedAt },
  }
  const r = mergeProgressItems(ledger, [s1], cache, T0 + 3000)
  assert.equal(r.ledger.items[0].status, 'continue')
  assert.equal(r.ledger.items[0].recentAt, s2.updatedAt, 'uses latest known session activity')
})

await ok('task sync: 实况回流按证据更新状态/下一步；paused无新消息保持下一步；done不改写', () => {
  const s = sess('s1', T0 + 3600000)
  const ledger = {
    items: [
      { id: 'wi:a', title: 'A', status: 'done', groups: ['opencode::D:/proj'], samples: ['A 已完成'], nextSteps: ['请验收'], recentAt: s.updatedAt, agents: ['opencode'] },
      { id: 'wi:p', title: 'P', status: 'done', groups: ['g:p'], samples: ['P 已完成'], nextSteps: ['不覆盖'], recentAt: s.updatedAt, agents: ['opencode'] },
      { id: 'wi:r', title: 'R', status: 'done', groups: ['g:r'], samples: ['R 完成'], nextSteps: ['不应覆盖 review 下一步'], recentAt: s.updatedAt, agents: ['opencode'] },
      { id: 'wi:h', title: 'H', status: 'done', groups: ['g:h'], samples: ['H 完成'], nextSteps: ['不应覆盖人工'], recentAt: s.updatedAt, agents: ['opencode'] },
      { id: 'wi:d', title: 'D', status: 'done', groups: ['g:d'], samples: ['D 完成'], nextSteps: ['不应覆盖 done'], recentAt: s.updatedAt, agents: ['opencode'] },
    ],
    sessionMeta: { 'opencode:s1': { key: s.key, agent: 'opencode', id: 's1', cwd: 'D:/proj', updatedAt: s.updatedAt } },
  }
  const tasks = [
    { id: 't-a', insightId: 'wi:a', status: 'doing', nextStep: '旧自动下一步', autoProgress: { status: 'doing', nextStep: '旧自动下一步', at: T0 }, updatedAt: T0 },
    { id: 't-p', insightId: 'wi:p', status: 'paused', nextStep: '等老板说继续', autoProgress: { status: 'doing', nextStep: 'old', at: T0 }, updatedAt: T0 },
    { id: 't-r', insightId: 'wi:r', status: 'review', nextStep: '等你试听', autoProgress: { status: 'review', nextStep: '等你试听', at: T0 }, updatedAt: T0 },
    { id: 't-h', insightId: 'wi:h', status: 'doing', nextStep: '人工下一步', autoProgress: { status: 'waiting', nextStep: '人工下一步', at: T0 }, updatedAt: T0 },
    { id: 't-d', insightId: 'wi:d', status: 'done', nextStep: '', updatedAt: T0 },
  ]
  const r = applyProgressToTasks(tasks, ledger.items, { touchedIds: ledger.items.map((x) => x.id), now: T0 + 7200000 })
  const by = new Map(r.tasks.map((t) => [t.id, t]))
  assert.equal(by.get('t-a').status, 'review', 'agent says done → waiting for boss confirmation, never auto done')
  assert.equal(by.get('t-a').nextStep, '请验收')
  assert.equal(by.get('t-a').progressNote, 'A 已完成')
  assert.ok(by.get('t-a').updatedAt > T0)
  assert.deepEqual(by.get('t-a').autoProgress.status, 'review')
  assert.equal(by.get('t-p').status, 'paused')
  assert.equal(by.get('t-p').nextStep, '等老板说继续')
  assert.equal(by.get('t-r').status, 'review')
  assert.equal(by.get('t-r').nextStep, '等你试听', 'review task without a new owner message keeps its formal nextStep')
  assert.equal(by.get('t-r').progressNote, 'R 完成', 'review task still gets progress note')
  assert.equal(by.get('t-h').status, 'review', 'manual/agent task follows fresh done evidence → review, never done')
  assert.equal(by.get('t-h').nextStep, '不应覆盖人工')
  assert.equal(by.get('t-h').observedState, 'done')
  assert.equal(by.get('t-d').status, 'done')
  assert.equal(r.tasks.some((t) => t.insightId === 'wi:p' && t.status === 'done'), false)
})

await ok('task sync creates a new task for a new item with review (if done) / doing and baseline', () => {
  const items = [
    { id: 'wi:new1', title: '新工作', status: 'done', groups: ['g'], summary: '完成了', suggestion: '', samples: ['做完了'], nextSteps: ['等确认'], recentAt: T0, agents: ['opencode'], roles: [] },
    { id: 'wi:new2', title: '进行中工作', status: 'continue', groups: ['g2'], summary: '在做', suggestion: '', samples: ['进展'], nextSteps: ['继续'], recentAt: T0, agents: ['dsh'], roles: [] },
  ]
  const r = applyProgressToTasks([], items, { touchedIds: items.map((x) => x.id), now: T0 })
  assert.equal(r.created, 2)
  const t1 = r.tasks.find((t) => t.insightId === 'wi:new1')
  const t2 = r.tasks.find((t) => t.insightId === 'wi:new2')
  assert.equal(t1.status, 'review'); assert.equal(t1.source, 'insight'); assert.equal(t1.id, 'task-insight-new1')
  assert.equal(t1.autoProgress.status, 'review')
  assert.equal(t2.status, 'doing'); assert.equal(t2.nextStep, '继续')
})

await ok('latestItemActivity prefers real session activity over stale item.recentAt', () => {
  const s = sess('s1', T0 + 5000000)
  const item = { id: 'wi:x', groups: ['opencode::D:/proj'], recentAt: T0 }
  const ledger = { sessionMeta: { [s.key]: { key: s.key, agent: 'opencode', id: 's1', cwd: 'D:/proj', updatedAt: s.updatedAt } } }
  assert.equal(latestItemActivity(item, ledger, 1), s.updatedAt)
  assert.equal(latestItemActivity(item, { sessionMeta: {} }, 42), T0)
})

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-progress-'))
  const store = createStore(dir)
  const s = store.loadSettings()
  s.enabled = true; s.onboardingDone = true; s.onboardingStage = 'ready'; s.channels.sessionId = 'session-owner'
  s.tasks = { ...(s.tasks || {}), defaultAdvancePolicy: 'auto' }
  s.llm = { ...s.llm, enabled: true, provider: 'fake', model: 'fake' }
  store.saveSettings(s)
  store.saveTriggers([])
  return { dir, store }
}
function withProgressLedger(store, extra = {}) {
  store.saveLedger({
    generatedAt: T0, days: 7, lastScanAt: T0, items: [], sessionMeta: {}, sessions: {}, resultsSeen: { 'opencode:old': 'old' },
    habits: {}, roster: {}, ...extra,
  })
  store.saveState({ ...store.loadState(), progressSync: { lastScanAt: T0 } })
}

function linkTasksFor(store, sessions){ const tasks=store.loadTasks(); for(const s of sessions){ tasks.push({ id: 'task-s-'+s.id, title: '任务'+s.id, status: 'doing', nextStep: '旧', autoProgress: { status: 'doing', nextStep: '旧', at: T0 }, sessionId: s.id, sessionKeys: [s.key], source: 'agent', updatedAt: T0 }) } store.saveTasks(tasks) }
await ok('runProgressSync: no change → zero LLM, advances scan cursor, keeps habits/results untouched', async () => {
  const { dir, store } = tmpStore()
  try {
    const sOld = sess('old', T0, { title: '已摘要旧会话' })
    withProgressLedger(store, { sessions: { [sOld.key]: { fp: fp(sOld), state: 'continue', doing: '旧', nextStep: '', result: '' } } })
    let calls = 0
    const r = await runProgressSync({
      store, llm: { complete() { throw new Error('must not call') } }, now: T0 + 60000,
      collect: async () => ({ sessions: [sOld] }), summarize: async () => { calls += 1; return 0 }, audit: () => {},
    })
    assert.equal(r.ok, true); assert.equal(r.changed, 0); assert.equal(r.summary, '无新变化'); assert.equal(calls, 0)
    assert.equal(store.loadState().progressSync.lastScanAt, T0 + 60000)
    assert.deepEqual(store.loadLedger().resultsSeen, { 'opencode:old': 'old' })
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

await ok('runProgressSync: changed session → summarize once, update task with review + progressNote, cooldown blocks next round', async () => {
  const { dir, store } = tmpStore()
  try {
    const sOld = sess('old', T0, { title: '旧' })
    withProgressLedger(store, {
      items: [{ id: 'wi:abc', title: '旧项', groups: ['opencode::D:/proj'], status: 'continue', recentAt: T0, samples: ['旧'], nextSteps: ['旧'], sessionKeys: [sOld.key], sessionIds: [sOld.id], legacy: false, frozen: false }],
      sessions: { [sOld.key]: { fp: fp(sOld), state: 'continue', doing: '旧', nextStep: '旧', result: '' } },
      sessionMeta: { [sOld.key]: { key: sOld.key, agent: 'opencode', id: 'old', cwd: 'D:/proj', updatedAt: T0 } },
    })
    store.saveTasks([{ id: 'task-insight-abc', insightId: 'wi:abc', title: '旧项', status: 'doing', nextStep: '旧', autoProgress: { status: 'doing', nextStep: '旧', at: T0 }, source: 'insight', updatedAt: T0 }])
    const sNew = sess('old', T0 + 120000, { title: '旧', userCount: 3 })
    let calls = 0; let lastAudit = []
    const r = await runProgressSync({
      store, llm: { complete: async () => ({ text: 'x' }) }, now: T0 + 200000,
      collect: async () => ({ sessions: [sNew] }),
      summarize: async ({ sessions, cache, retries }) => { calls += 1; assert.equal(retries, 1); assert.equal(sessions.length, 1); cache[sNew.key] = { fp: fp(sNew), state: 'continue', doing: '正在补齐最后验证', result: '', nextStep: '跑完最后一次冒烟', updatedAt: sNew.updatedAt }; return 1 },
      audit: (e) => lastAudit.push(e),
    })
    assert.equal(r.ok, true); assert.equal(r.changed, 1); assert.equal(r.summarized, 1); assert.equal(r.updated, 1); assert.equal(calls, 1)
    const t = store.loadTasks()[0]
    assert.equal(t.status, 'doing')
    assert.equal(t.nextStep, '跑完最后一次冒烟')
    assert.equal(t.progressNote, '正在补齐最后验证')
    assert.equal(t.autoProgress.status, 'doing')
    assert.ok(lastAudit.some((e) => e.type === 'progress_synced' && e.tasksChanged === 1))
    const st = store.loadState().progressSync
    assert.equal(st.lastScanAt, T0 + 200000)
    assert.equal(st.lastStatus, 'ok')
    const before = calls
    const r2 = await runProgressSync({ store, llm: { complete: async () => ({ text: 'x' }) }, now: T0 + 260000, collect: async () => { throw new Error('must not collect during cooldown') }, summarize: async () => { calls += 1; return 0 } })
    assert.equal(r2.skipped, 'cooldown'); assert.equal(calls, before)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

await ok('runProgressSync: summarize failure does not advance cursor; retries later', async () => {
  const { dir, store } = tmpStore()
  try {
    withProgressLedger(store)
    const sNew = sess('n1', T0 + 1000)
    const audits = []
    const opts = { store, llm: { complete: async () => ({ text: '' }) }, collect: async () => ({ sessions: [sNew] }), summarize: async () => 0, audit: (e) => audits.push(e) }
    const r = await runProgressSync({ ...opts, now: T0 + 60000 })
    assert.equal(r.ok, false); assert.equal(r.skipped, 'summarize-empty')
    assert.equal(store.loadState().progressSync.lastScanAt, T0)
    assert.ok(audits.some((e) => e.type === 'progress_sync_error'))
    const state = store.loadState(); state.progressSync.lastLLMAt = 0; store.saveState(state)
    let called = 0
    const r2 = await runProgressSync({ ...opts, now: T0 + 120000, summarize: async ({ cache }) => { called += 1; cache[sNew.key] = { fp: fp(sNew), state: 'continue', doing: '恢复后摘要', nextStep: '', result: '', updatedAt: sNew.updatedAt }; return 1 } })
    assert.equal(called, 1); assert.equal(r2.ok, true); assert.equal(store.loadState().progressSync.lastScanAt, T0 + 120000)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

await ok('runProgressSync caps one round at 8 changed sessions and carries the rest to the next round', async () => {
  const { dir, store } = tmpStore()
  try {
    withProgressLedger(store)
    const sessions = []
    for (let i = 0; i < 10; i++) sessions.push(sess('b' + i, T0 + 1000 * (i + 1), { cwd: 'D:/p' + i, title: '项目' + i }))
    linkTasksFor(store, sessions)
    let rounds = []
    const summarize = async ({ sessions: batch, cache }) => { rounds.push(batch.length); for (const s of batch) cache[s.key] = { fp: fp(s), state: 'continue', doing: '进展' + s.id, nextStep: '继续' + s.id, result: '', updatedAt: s.updatedAt }; return batch.length }
    const r1 = await runProgressSync({ store, llm: { complete: async () => ({ text: 'x' }) }, now: T0 + 100000, collect: async () => ({ sessions }), summarize, audit: () => {} })
    assert.equal(rounds[0], 8)
    assert.equal(r1.changed, 10); assert.equal(r1.summarized, 8); assert.equal(r1.remaining, 2)
    assert.equal(store.loadState().progressSync.lastScanAt, T0 - 3000, 'cursor stays (3s overlap) until all changed sessions processed')
    assert.equal(store.loadTasks().filter((t) => t.progressNote).length, 8)
    const state = store.loadState(); state.progressSync.lastLLMAt = 0; store.saveState(state)
    const r2 = await runProgressSync({ store, llm: { complete: async () => ({ text: 'x' }) }, now: T0 + 200000, collect: async () => ({ sessions }), summarize, audit: () => {} })
    assert.deepEqual(rounds, [8, 2])
    assert.equal(r2.changed, 2); assert.equal(r2.summarized, 2); assert.equal(r2.remaining, 0)
    assert.equal(store.loadState().progressSync.lastScanAt, T0 + 200000)
    assert.equal(store.loadTasks().filter((t) => t.progressNote).length, 10)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

await ok('progress merge ignores a stale (>24h) continue session once the newest session is done', () => {
  const oldS = sess('old', T0 - 48 * 3600000)
  const newS = sess('new', T0)
  const ledger = {
    items: [{ id: 'wi:x', title: '多会话任务', groups: ['opencode::D:/proj'], status: 'continue', recentAt: oldS.updatedAt, sessionKeys: [oldS.key, newS.key] }],
    sessionMeta: {
      'opencode:old': { key: oldS.key, agent: 'opencode', id: 'old', cwd: 'D:/proj', updatedAt: oldS.updatedAt },
      'opencode:new': { key: newS.key, agent: 'opencode', id: 'new', cwd: 'D:/proj', updatedAt: newS.updatedAt },
    },
    sessions: {},
  }
  const cache = {
    'opencode:old': { fp: fp(oldS), state: 'continue', doing: '很久以前还在继续', nextStep: '旧下一步', result: '', updatedAt: oldS.updatedAt },
    'opencode:new': { fp: fp(newS), state: 'done', doing: '新会话把活做完了', nextStep: '等确认', result: '完成', updatedAt: newS.updatedAt },
  }
  const r = mergeProgressItems(ledger, [newS], cache, T0 + 1000)
  assert.equal(r.ledger.items[0].status, 'done', 'stale continue session must not pin a multi-session item to continue forever')
  assert.equal(r.ledger.items[0].recentAt, newS.updatedAt)
  // 两个会话都活跃（24h 内）时，任一 continue 仍让任务保持 continue
  const recentOld = sess('old2', T0 - 2 * 3600000)
  const ledger2 = { items: [{ id: 'wi:y', title: '活跃多会话', groups: ['opencode::D:/proj'], status: 'continue', sessionKeys: [recentOld.key, newS.key] }], sessionMeta: { 'opencode:old2': { key: recentOld.key, agent: 'opencode', id: 'old2', cwd: 'D:/proj', updatedAt: recentOld.updatedAt }, 'opencode:new': { key: newS.key, agent: 'opencode', id: 'new', cwd: 'D:/proj', updatedAt: newS.updatedAt } }, sessions: {} }
  const cache2 = { ...cache, [recentOld.key]: { fp: fp(recentOld), state: 'continue', doing: '另一个活跃会话', nextStep: '', result: '', updatedAt: recentOld.updatedAt } }
  assert.equal(mergeProgressItems(ledger2, [newS], cache2, T0 + 1000).ledger.items[0].status, 'continue')
})

await ok('fair batching: deferred older changes are prioritized next round even when new sessions keep arriving', async () => {
  const { dir, store } = tmpStore()
  try {
    withProgressLedger(store)
    const sessions = []
    for (let i = 0; i < 10; i++) sessions.push(sess('f' + i, T0 + 1000 * (i + 1), { cwd: 'D:/p' + i, title: '项目' + i }))
    linkTasksFor(store, sessions)
    const rounds = []
    let summaryCalls = 0
    const summarize = async ({ sessions: batch, cache }) => {
      summaryCalls += 1
      rounds.push(batch.map((s) => s.id))
      for (const s of batch) cache[s.key] = { fp: fp(s), state: 'continue', doing: '进展' + s.id, nextStep: '继续' + s.id, result: '', updatedAt: s.updatedAt }
      return batch.length
    }
    const r1 = await runProgressSync({ store, llm: { complete: async () => ({ text: 'x' }) }, now: T0 + 100000, collect: async () => ({ sessions }), summarize, audit: () => {} })
    assert.equal(r1.summarized, 8); assert.equal(r1.remaining, 2)
    const deferredKeys = Object.keys(store.loadState().progressSync.deferred || {})
    assert.equal(deferredKeys.length, 2)
    // 第二轮前又来了一个更新的会话（f10）与一次更新的活动：上一轮 deferred 的两个旧会话必须优先于新会话处理
    const extra = sess('f10', T0 + 50000, { cwd: 'D:/p10', title: '项目10' })
    sessions.push(extra)
    linkTasksFor(store, [extra])
    const state = store.loadState(); state.progressSync.lastLLMAt = 0; store.saveState(state)
    const r2 = await runProgressSync({ store, llm: { complete: async () => ({ text: 'x' }) }, now: T0 + 600000, collect: async () => ({ sessions }), summarize, audit: () => {} })
    assert.equal(summaryCalls, 2)
    assert.deepEqual(rounds[1].slice(0, 2).sort(), deferredKeys.map((k) => k.split(':')[1]).sort(), 'deferred sessions come first in the next batch')
    assert.ok(rounds[1].includes('f10'), 'new change still gets processed in the leftover capacity')
    assert.equal(r2.remaining, 0)
    assert.equal(Object.keys(store.loadState().progressSync.deferred || {}).length, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})


await ok('REGRESSION 2026-12-29: new session in a workspace of an old DONE task is NOT merged into it; it is reported unlinked until a task links it', () => {
  const T = new Date(2026, 11, 29, 16, 40, 0).getTime()
  const oldS = { key: 'dsh:session-old', agent: 'dsh', id: 'session-old', title: '多助手协作平台升级', cwd: 'D:/DSH Workspace', updatedAt: T - 86400000, createdAt: T - 2 * 86400000, userCount: 2, assistantCount: 2, eventCount: 10, outcome: 'done', lastAssistant: 'old' }
  const newS = { key: 'dsh:session-new', agent: 'dsh', id: 'session-new', title: '简历内容更新与投递准备', cwd: 'D:/DSH Workspace', updatedAt: T, createdAt: T - 3600000, userCount: 9, assistantCount: 12, eventCount: 110, outcome: 'continue', lastAssistant: '六份简历已改好' }
  const oldCache = { fp: fp(oldS), state: 'done', doing: '平台已升级完', nextStep: '', result: '完成', updatedAt: oldS.updatedAt }
  const newCache = { [newS.key]: { fp: fp(newS), state: 'continue', doing: '按七项确认改简历', result: '', nextStep: '投递', updatedAt: newS.updatedAt } }
  const tasks = [{ id: 'task-insight-old', insightId: 'wi:old', title: '多助手协作平台升级', status: 'done', archived: false }]
  const ledger = {
    items: [{ id: 'wi:old', title: '多助手协作平台升级', groups: ['dsh::D:/DSH Workspace'], status: 'done', sessionCount: 13, agents: ['dsh'], samples: ['平台已升级完'], nextSteps: [], recentAt: oldS.updatedAt }],
    sessionMeta: { [oldS.key]: { key: oldS.key, agent: 'dsh', id: oldS.id, title: oldS.title, cwd: oldS.cwd, updatedAt: oldS.updatedAt } },
    sessions: { [oldS.key]: oldCache },
  }
  const r = mergeProgressItems(ledger, [newS], { ...oldCache, ...newCache }, T + 1000, { tasks })
  assert.equal(r.ledger.items.length, 1, 'must not create or merge into an old item just because cwd matches')
  const old = r.ledger.items[0]
  assert.equal(old.status, 'done'); assert.equal(old.sessionCount, 13); assert.deepEqual(old.samples, ['平台已升级完'])
  assert.deepEqual(old.sessionKeys, [], 'old done item is not polluted by the new session')
  assert.equal(r.unlinked.length, 1); assert.equal(r.unlinked[0].id, newS.id)
  const noTask = applyProgressToTasks(tasks, r.ledger.items, { touchedIds: r.touchedIds, now: T + 1000 })
  assert.equal(noTask.changed, 0); assert.equal(noTask.created, 0); assert.equal(noTask.tasks.length, 1)
  // 大总管核实后立卡并带 sessionId → 进度同步才能绑定并更新这张卡（不重复建卡）
  const linkedTasks = [...tasks, { id: 'task-resume', title: '简历内容更新与投递准备', status: 'doing', nextStep: '按确认改简历', autoProgress: { status: 'doing', nextStep: '按确认改简历', at: T }, sessionId: newS.id, source: 'agent' }]
  const r2 = mergeProgressItems({ ...r.ledger, sessions: { ...r.ledger.sessions, ...oldCache } }, [newS], newCache, T + 20000, { tasks: linkedTasks })
  assert.equal(r2.ledger.items.length, 2); assert.equal(r2.unlinked.length, 0)
  const ni = r2.ledger.items.find((x) => x.id !== 'wi:old')
  assert.equal(ni.title, '简历内容更新与投递准备'); assert.deepEqual(ni.sessionKeys, [newS.key])
  const ap = applyProgressToTasks(linkedTasks, r2.ledger.items, { touchedIds: r2.touchedIds, now: T + 20000 })
  const card = ap.tasks.find((t) => t.id === 'task-resume')
  assert.equal(card.status, 'doing'); assert.equal(card.progressNote, '按七项确认改简历'); assert.deepEqual(card.sessionKeys, [newS.key])
  assert.equal(ap.created, 0, 'linked card is updated, not duplicated')
  assert.equal(ap.tasks.find((t) => t.id === 'task-insight-old').status, 'done')
})

await ok('SELF-REVIEW 2026-12-29: title fallback ignores done/paused tasks; source=agent task now syncs evidence status/nextStep (never auto done)', () => {
  const T = new Date(2026, 11, 29, 19, 0, 0).getTime()
  // 非 DSH 源（opencode/Hermes）只有 stateHint：它从 running→done/failed 必须改变指纹，否则完成/失败状态变化会被漏同步
  const baseHint = { key: 'hermes:h1', agent: 'hermes', id: 'h1', title: 'T', updatedAt: T, userCount: 1, stateHint: '' }
  assert.notEqual(fp(baseHint), fp({ ...baseHint, stateHint: 'done' }))
  assert.notEqual(fp(baseHint), fp({ ...baseHint, stateHint: 'failed' }))
  const s = { key: 'opencode:new2', agent: 'opencode', id: 'new2', title: '旧项目继续优化', cwd: 'D:/proj', updatedAt: T, createdAt: T - 3600000, userCount: 3, assistantCount: 2, lastAssistant: 'x', outcome: 'continue' }
  const ledger = { items: [], sessionMeta: {}, sessions: {} }
  const cache = { [s.key]: { fp: fp(s), state: 'done', doing: '本轮又推进了一步', result: '', nextStep: '等确认', updatedAt: T } }
  // 同名旧任务已完成/暂停：不能被标题 fallback 误当成当前任务（否则进度被跳过、还不报 unlinked）
  for (const status of ['done', 'paused']) {
    const r = mergeProgressItems(ledger, [s], cache, T + 1000, { tasks: [{ id: 'task-old-same', title: '旧项目继续优化', status, source: 'agent' }] })
    assert.equal(r.ledger.items.length, 0, status + ' 同名任务不应吞掉新会话')
    assert.equal(r.unlinked.length, 1); assert.equal(r.unlinked[0].key, s.key)
  }
  // 活跃的人工任务（大总管/老板建，source=agent）：按显式 sessionId 绑定并更新进展说明，但不自动改状态/下一步，也不套自动基线
  const active = { id: 'task-agent', title: '人工卡', status: 'waiting', nextStep: '等老板决定', source: 'agent', sessionId: s.id, updatedAt: T - 5000 }
  const r2 = mergeProgressItems(ledger, [s], cache, T + 1000, { tasks: [active] })
  assert.equal(r2.unlinked.length, 0); assert.equal(r2.ledger.items.length, 1)
  const ap = applyProgressToTasks([active], r2.ledger.items, { touchedIds: r2.touchedIds, now: T + 1000 })
  const card = ap.tasks.find((t) => t.id === 'task-agent')
  assert.equal(card.status, 'review', 'fresh done evidence moves manual task to review for acceptance, never auto done')
  assert.equal(card.nextStep, '等确认')
  assert.equal(card.progressNote, '本轮又推进了一步')
  assert.equal(card.source, 'agent')
  assert.equal(card.autoProgress?.status, 'review')
  assert.equal(card.sessionId, s.id)
})

await ok('SELF-REVIEW 2026-12-29: title-matched active manual task without sessionId gets bound, not duplicated as a new task-insight card', () => {
  const T = new Date(2026, 11, 29, 20, 42, 0).getTime()
  const s = { key: 'dsh:session-resume', agent: 'dsh', id: 'session-resume', title: '简历内容更新与投递准备', cwd: 'D:/DSH Workspace', updatedAt: T, createdAt: T - 3600000, userCount: 3, assistantCount: 3, eventCount: 20, outcome: 'continue', lastAssistant: '简历已改好，等登录' }
  const cache = { [s.key]: { fp: fp(s), state: 'waiting', doing: '等登录招聘网站', result: '', nextStep: '等老板登录后继续投递', updatedAt: T } }
  const tasks = [{ id: 'task-1798537049917-2995', title: '简历内容更新与投递准备', status: 'waiting', nextStep: '等老板登录后继续投递', source: 'agent', updatedAt: T - 1000 }]
  const r = mergeProgressItems({ items: [], sessionMeta: {}, sessions: {} }, [s], cache, T + 1000, { tasks })
  assert.equal(r.unlinked.length, 0); assert.equal(r.ledger.items.length, 1)
  const item = r.ledger.items[0]
  assert.equal(r.boundTaskIds[item.id], tasks[0].id, 'merge knows the title-matched active task')
  const ap = applyProgressToTasks(tasks, r.ledger.items, { touchedIds: r.touchedIds, now: T + 1000, taskBindings: r.boundTaskIds })
  assert.equal(ap.created, 0, 'must not create a duplicate task-insight card')
  assert.equal(ap.tasks.length, 1)
  const t = ap.tasks[0]
  assert.equal(t.sessionId, s.id); assert.deepEqual(t.sessionKeys, [s.key]); assert.deepEqual(t.sessionIds, [s.id])
  assert.equal(t.status, 'waiting'); assert.equal(t.nextStep, '等老板登录后继续投递'); assert.equal(t.source, 'agent')
  assert.equal(t.progressNote, '等登录招聘网站')
})

await ok('SELF-REVIEW 2026-12-29: progress never revives legacy/frozen items or binds new sessions to done/paused tasks; such sessions go unlinked', () => {
  const T = new Date(2026, 11, 29, 20, 50, 0).getTime()
  const s = { key: 'dsh:session-new-topic', agent: 'dsh', id: 'session-new-topic', title: '全新的独立主题', cwd: 'D:/DSH Workspace', updatedAt: T, createdAt: T - 3600000, userCount: 2, assistantCount: 2, eventCount: 10, outcome: 'continue', lastAssistant: '新主题进展' }
  const cache = { [s.key]: { fp: fp(s), state: 'continue', doing: '新主题进行中', result: '', nextStep: '', updatedAt: T } }
  const legacyTask = { id: 'task-insight-legacy', insightId: 'wi:legacy', title: '旧短剧', status: 'waiting', source: 'insight' }
  // 迁移前的旧项连 legacy/frozen 标记都没有：progress 也不能按目录/标题把它当旧项继续塞新会话
  const legacyItem = { id: 'wi:legacy', title: '旧短剧', status: 'continue', groups: ['dsh::D:/DSH Workspace'], samples: ['旧进展'], nextSteps: [], sessionKeys: [], sessionCount: 13, agents: ['dsh'] }
  const r = mergeProgressItems({ items: [legacyItem], sessionMeta: {}, sessions: {}, sessionOwner: {} }, [s], cache, T + 1000, { tasks: [legacyTask] })
  assert.equal(r.unlinked.length, 1, 'new session is not absorbed into frozen legacy item')
  assert.deepEqual(r.ledger.items[0].sessionKeys, []); assert.deepEqual(r.ledger.items[0].samples, ['旧进展']); assert.equal(r.ledger.items[0].status, 'continue')
  assert.equal(r.boundTaskIds['wi:legacy'], undefined)
  // frozen bound item（任务 done）：session 新变化也不得改写 item，交给发现/大总管另立新工作
  const doneTask = { id: 'task-done-old', insightId: 'wi:frozen', title: '已交付工作', status: 'done', source: 'insight' }
  const frozenItem = { id: 'wi:frozen', title: '已交付工作', status: 'done', legacy: false, frozen: true, origin: 'insight', groups: ['dsh::D:/DSH Workspace'], samples: ['旧成果'], nextSteps: [], sessionKeys: [s.key], sessionIds: [s.id], sessionCount: 1, agents: ['dsh'] }
  const r2 = mergeProgressItems({ items: [frozenItem], sessionMeta: {}, sessions: {}, sessionOwner: { [s.key]: 'wi:frozen' } }, [s], cache, T + 2000, { tasks: [doneTask] })
  assert.equal(r2.unlinked.length, 1)
  const after = r2.ledger.items.find((x) => x.id === 'wi:frozen')
  assert.deepEqual(after.samples, ['旧成果']); assert.equal(after.status, 'done'); assert.deepEqual(after.sessionKeys, [s.key])
  assert.equal(r2.boundTaskIds['wi:frozen'], undefined)
})

await ok('summarizeSessions: unchanged semantics skip LLM on tool/event noise; real content changes use shorter incremental update prompt', async () => {
  const s1 = sess('s-sem', T0 + 1000, { userTexts: ['请继续推进', '先补测试'], lastAssistant: '测试补完了' })
  const cache = {}
  const prompts = []
  const audits = []
  const llm = { async complete(prompt) { prompts.push(prompt); return { text: JSON.stringify({ key: s1.key, doing: '推进测试', result: '测试已完成', state: 'continue', nextStep: '继续验证' }) } } }
  const n1 = await summarizeSessions({ llm, sessions: [s1], cache, audit: (e) => audits.push(e) })
  assert.equal(n1, 1); assert.equal(prompts.length, 1)
  assert.ok(cache[s1.key].semFp && cache[s1.key].fp === fp(s1), 'summary stores semantic + technical fingerprint')
  // 只有工具调用/事件计数变化：复用摘要、更新技术指纹、零 LLM
  const noise = { ...s1, assistantCount: 9, eventCount: 99, updatedAt: s1.updatedAt + 5000 }
  const n2 = await summarizeSessions({ llm, sessions: [noise], cache, audit: (e) => audits.push(e) })
  assert.equal(n2, 1, 'noise-only change counts as cached summary')
  assert.equal(prompts.length, 1, 'noise-only change does not call LLM')
  assert.equal(cache[s1.key].fp, fp(noise), 'technical fingerprint advanced to stop repeated scan')
  assert.equal(cache[s1.key].doing, '推进测试')
  assert.ok(audits.some((a) => a.type === 'insight_summary_noise_skipped' && a.count === 1))
  // 真正的新用户消息：走增量更新 prompt（带上次摘要、不带首条用户历史/完整字段指南）
  const real = { ...noise, userCount: 3, userTexts: ['请继续推进', '先补测试', '上线后告诉我'], lastAssistant: '已经上线', updatedAt: noise.updatedAt + 5000 }
  const n3 = await summarizeSessions({ llm, sessions: [real], cache, audit: (e) => audits.push(e) })
  assert.equal(n3, 1); assert.equal(prompts.length, 2)
  assert.ok(prompts[1].includes('增量更新助手') && prompts[1].includes('上次摘要') && prompts[1].includes('最新用户说：上线后告诉我'))
  assert.ok(!prompts[1].includes('请继续推进'), 'incremental prompt drops the old first user message')
  assert.ok(!prompts[1].includes('写进界面的字也必须遵守'), 'incremental prompt drops repeated field-guide boilerplate')
  assert.ok(prompts[1].includes('即使只有一个会话') && prompts[1].includes('必须') && prompts[1].includes('key'), 'incremental prompt explicitly requires key even for one session')
  // 真实模型可能漏 key：单会话无 key 输出应救回；嵌套花括号的 JSON 值不能被切碎
  const cache2 = { [s1.key]: { fp: 'old', doing: '旧摘要', result: '', state: 'continue', nextStep: '', updatedAt: s1.updatedAt } }
  const llmKeyless = { async complete() { return { text: '{"doing":"无 key 也能更新","result":"补完测试","state":"continue","nextStep":"继续观察"}' } } }
  const n4 = await summarizeSessions({ llm: llmKeyless, sessions: [real], cache: cache2, audit: () => {} })
  assert.equal(n4, 1, 'single-session keyless JSON is accepted')
  assert.equal(cache2[s1.key].doing, '无 key 也能更新'); assert.equal(cache2[s1.key].result, '补完测试')
  const nested = parseJsonObjects('{"key":"a","doing":"处理 {x} 与 {\\"nested\\":1} 结构","result":"ok","state":"done","nextStep":""}')
  assert.equal(nested.length, 1); assert.ok(nested[0].doing.includes('{x}') && nested[0].doing.includes('{"nested":1}'))
})

await ok('progress running-session debounce: assistant tool churn waits up to debounce window; new user message/turn end summarizes immediately; deferred sessions not lost', async () => {
  const { dir, store } = tmpStore()
  try {
    const base = { key: 'dsh:run-1', agent: 'dsh', id: 'run-1', title: '运行中会话', cwd: 'D:/proj', createdAt: T0, role: 'dsh', userCount: 2, userTexts: ['开始', '最新用户话'], lastAssistant: '旧助手话', outcome: '', stateHint: '' }
    const prevSem = summarySemanticFingerprint(base)
    const prev = { fp: fp(base), semFp: prevSem, userSig: sessionUserSignal(base), summarizedAt: T0, doing: '旧摘要', result: '', state: 'continue', nextStep: '继续', updatedAt: T0 }
    const runningChanged = { ...base, updatedAt: T0 + 30000, lastAssistant: '新的中间输出', assistantCount: 5, eventCount: 20 }
    assert.equal(isDshSessionRunning(runningChanged), true)
    assert.equal(shouldDeferProgressSummary(runningChanged, prev, T0 + 5 * 60000), true, 'assistant churn inside debounce window defers')
    assert.equal(shouldDeferProgressSummary(runningChanged, prev, T0 + 10 * 60000), false, 'after debounce window it is summarized')
    assert.equal(shouldDeferProgressSummary({ ...runningChanged, outcome: 'done', turnEndKind: 'completed' }, prev, T0 + 60000), false, 'completed turn summarizes immediately')
    assert.equal(shouldDeferProgressSummary({ ...runningChanged, userCount: 3, userTexts: ['开始', '最新用户话', '新用户要求'] }, prev, T0 + 60000), false, 'new user message summarizes immediately')
    assert.equal(shouldDeferProgressSummary(base, prev, T0 + 60000), false, 'semantic-unchanged noise uses zero-LLM fingerprint refresh, not defer')
    withProgressLedger(store, { sessions: { [base.key]: prev }, sessionMeta: { [base.key]: { key: base.key, agent: 'dsh', id: 'run-1', title: base.title, cwd: base.cwd, updatedAt: base.updatedAt } } })
    store.saveState({ ...store.loadState(), progressSync: { lastScanAt: T0, lastRunAt: 0, lastLLMAt: 0, deferred: {} } })
    let calls = 0; const audits = []
    const summarize = async ({ sessions, cache, now }) => {
      calls += 1
      for (const s of sessions) cache[s.key] = { fp: fp(s), semFp: summarySemanticFingerprint(s), userSig: sessionUserSignal(s), summarizedAt: now, doing: '新摘要', result: '', state: 'continue', nextStep: '继续', updatedAt: s.updatedAt }
      return sessions.length
    }
    const r1 = await runProgressSync({ store, llm: { complete: async () => ({ text: 'x' }) }, now: T0 + 5 * 60000, collect: async () => ({ sessions: [runningChanged] }), summarize, audit: (e) => audits.push(e) })
    assert.equal(r1.ok, true); assert.equal(r1.skipped, 'deferred'); assert.equal(r1.summarized, 0); assert.equal(calls, 0)
    assert.equal(store.loadState().progressSync.lastStatus, 'deferred')
    assert.equal(store.loadState().progressSync.lastScanAt, T0, 'cursor kept so deferred running session is re-collected')
    assert.ok(audits.some((e) => e.type === 'progress_deferred' && e.count === 1))
    // 冷却不挡延后的重试；超过去抖窗口后正常摘要并推进游标
    const r2 = await runProgressSync({ store, llm: { complete: async () => ({ text: 'x' }) }, now: T0 + 11 * 60000, collect: async () => ({ sessions: [runningChanged] }), summarize, audit: (e) => audits.push(e) })
    assert.equal(r2.ok, true); assert.equal(r2.summarized, 1); assert.equal(calls, 1)
    assert.equal(store.loadState().progressSync.lastStatus, 'ok')
    assert.equal(store.loadState().progressSync.lastScanAt, T0 + 11 * 60000)
    // 新用户消息在去抖窗口内也立即摘要
    const cacheCur = store.loadLedger().sessions?.[base.key] || {}
    assert.equal(shouldDeferProgressSummary({ ...runningChanged, outcome: 'done' }, cacheCur, T0 + 12 * 60000), false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

await ok('task evidence sync: old done task sharing a session cannot shadow the active task; active review→doing on fresh owner message and links are saved', () => {
  const T = T0 + 48 * 3600000
  const s = sess('shared-session', T + 2000, {
    userCount: 3, lastUserAt: T + 1500, lastUserText: '继续推进新功能', lastAssistantAt: T + 1900,
    lastAssistantText: '已开始推进', outcome: 'done', userTexts: ['开始', '继续推进新功能'],
  })
  const oldItem = { id: 'wi:old', title: '旧任务', status: 'done', groups: [], summary: '', samples: ['old'], nextSteps: ['old'], agents: [], roles: [], sessionKeys: [s.key], sessionIds: [s.id], recentAt: T - 1000, legacy: false, frozen: true }
  const oldTask = { id: 'task-old-done', title: '旧任务', status: 'done', source: 'insight', insightId: 'wi:old', sessionKeys: [s.key], updatedAt: T - 100000 }
  const activeTask = { id: 'task-active-review', title: '当前任务', status: 'review', source: 'agent', sessionId: s.id, nextStep: '旧下一步：等验收', updatedAt: T - 5000, statusChangedAt: T - 5000 }
  const ledger = { items: [oldItem], sessionMeta: { [s.key]: { key: s.key, agent: s.agent, id: s.id, cwd: s.cwd, updatedAt: T } }, sessions: {}, sessionOwner: { [s.key]: 'wi:old' } }
  const cache = { [s.key]: { fp: fp(s), state: 'continue', doing: '老板已让继续推进新功能', result: '正在按新要求推进', nextStep: '继续验证新功能', updatedAt: T + 2000 } }
  const merged = mergeProgressItems(ledger, [s], cache, T + 3000, { tasks: [oldTask, activeTask] })
  assert.equal(merged.unlinked.length, 0)
  const newItem = merged.ledger.items.find((x) => x.id !== 'wi:old')
  assert.ok(newItem, 'new active item created for the shared session')
  assert.equal(merged.boundTaskIds[newItem.id], activeTask.id, 'new item binds to active task, not old done task')
  const evidence = {
    [s.key]: { updatedAt: T + 2000, lastUserAt: T + 1500, lastUserText: '继续推进新功能', lastAssistantAt: T + 1900, lastAssistantText: '已开始推进', userSig: sessionUserSignal(s), state: 'continue', doing: '老板已让继续推进新功能', result: '正在按新要求推进', nextStep: '继续验证新功能' },
  }
  const ap = applyProgressToTasks([oldTask, activeTask], merged.ledger.items, { touchedIds: merged.touchedIds, now: T + 3000, taskBindings: merged.boundTaskIds, evidence })
  const active = ap.tasks.find((t) => t.id === activeTask.id)
  const old = ap.tasks.find((t) => t.id === oldTask.id)
  assert.equal(active.status, 'doing', 'owner new message reopens a review task to doing')
  assert.equal(active.nextStep, '继续验证新功能')
  assert.equal(active.progressNote, '老板已让继续推进新功能', 'ongoing doing takes priority over a previous result')
  assert.equal(active.observedState, 'continue')
  assert.equal(active.latestUserText, '继续推进新功能')
  assert.equal(active.latestUserAt, T + 1500)
  assert.equal(active.observedAt, T + 2000)
  assert.ok(active.sessionKeys.includes(s.key), 'task keeps the session binding')
  assert.ok(active.updatedAt > T, 'board layer updatedAt advances only for a real board change')
  assert.equal(old.status, 'done'); assert.equal(old.nextStep, undefined, 'old done task is untouched')
  assert.ok(ap.linksChanged >= 1)
  assert.ok(ap.autoLog.some((x) => x.taskId === activeTask.id && x.fromStatus === 'review' && x.toStatus === 'doing' && x.ownerNew))
})

await ok('task evidence sync: owner-new resumes paused; pinned status/nextStep are protected and conflict is surfaced', () => {
  const T = new Date(2026, 11, 31, 12, 0, 0).getTime()
  const key = 'dsh:session-owner-push'
  const items = [
    { id: 'wi:rev', title: '待验收任务', status: 'continue', summary: '', samples: ['正在推进'], nextSteps: ['继续验证新功能'], recentAt: T + 2000, agents: ['dsh'], roles: [], sessionKeys: [key], sessionIds: ['session-owner-push'] },
    { id: 'wi:pause', title: '暂停任务', status: 'continue', summary: '', samples: ['老板让继续'], nextSteps: ['继续原计划'], recentAt: T + 2000, agents: ['dsh'], roles: [], sessionKeys: [key], sessionIds: ['session-owner-push'] },
    { id: 'wi:pin', title: '锁定任务', status: 'continue', summary: '', samples: ['老板让继续'], nextSteps: ['建议继续但字段已锁'], recentAt: T + 2000, agents: ['dsh'], roles: [], sessionKeys: [key], sessionIds: ['session-owner-push'] },
  ]
  const tasks = [
    { id: 't-review', insightId: 'wi:rev', title: '待验收任务', status: 'review', source: 'agent', nextStep: '等老板验收', observedUserSig: 'oldSig', statusChangedAt: T - 5000, updatedAt: T - 5000 },
    { id: 't-paused', insightId: 'wi:pause', title: '暂停任务', status: 'paused', source: 'agent', nextStep: '等老板说继续', observedUserSig: 'oldSig', statusChangedAt: T - 5000, updatedAt: T - 5000 },
    { id: 't-pinned', insightId: 'wi:pin', title: '锁定任务', status: 'review', source: 'agent', nextStep: '锁定，不覆盖', observedUserSig: 'oldSig', pinnedFields: ['status', 'nextStep'], statusChangedAt: T - 5000, updatedAt: T - 5000 },
  ]
  const evidence = {
    [key]: { updatedAt: T + 2000, lastUserAt: T + 1500, lastUserText: '继续做，有新要求', lastAssistantAt: T + 1900, lastAssistantText: '开始执行新要求', userSig: 'newSig', state: 'continue', doing: '按老板新要求推进', result: '已开始按新要求推进', nextStep: '继续验证新功能' },
  }
  const ap = applyProgressToTasks(tasks, items, { touchedIds: items.map((x) => x.id), now: T + 3000, evidence })
  const by = new Map(ap.tasks.map((t) => [t.id, t]))
  assert.equal(by.get('t-review').status, 'doing'); assert.equal(by.get('t-review').nextStep, '继续验证新功能')
  assert.equal(by.get('t-paused').status, 'doing'); assert.equal(by.get('t-paused').nextStep, '继续验证新功能')
  assert.equal(by.get('t-pinned').status, 'review'); assert.equal(by.get('t-pinned').nextStep, '锁定，不覆盖')
  // 状态被锁定挡下时未进入 doing，按新口径不同步正式 nextStep，只记录 status 冲突；用户指纹也保留，解锁后同一条消息仍可恢复。
  assert.deepEqual(by.get('t-pinned').syncConflict.fields, ['status'])
  assert.equal(by.get('t-pinned').observedUserSig, 'oldSig')
  assert.equal(by.get('t-pinned').liveUserSig, undefined)
  assert.equal(by.get('t-pinned').observedResult, '按老板新要求推进', 'observed layer still updates when board fields are pinned')
  // 没有新老板消息的待验收任务保持 review（即使同批另一个 item 有 ownerNew）
  const stale = applyProgressToTasks([{ id: 't-review-only', insightId: 'wi:oldnews', title: '旧消息', status: 'review', nextStep: '等验收', observedUserSig: 'newSig', statusChangedAt: T - 1000, updatedAt: T + 5000 }], [{ id: 'wi:oldnews', title: '旧消息', status: 'continue', samples: ['x'], nextSteps: ['等验收'], sessionKeys: [key], sessionIds: ['session-owner-push'], recentAt: T + 2000 }], { touchedIds: ['wi:oldnews'], now: T + 3000, evidence })
  assert.equal(stale.tasks[0].status, 'review', 'review stays review without a new owner message')
})

await ok('owner rollover: active task links inherit new session id/key; done task is untouched', () => {
  const T = Date.now()
  const tasks = [
    { id: 't-live', title: '活跃任务', status: 'review', sessionId: 'session-old-owner', sessionIds: ['session-old-owner'], sessionKeys: ['dsh:session-old-owner'], updatedAt: T - 5000 },
    { id: 't-done', title: '旧已完成', status: 'done', sessionId: 'session-old-owner', sessionIds: ['session-old-owner'], sessionKeys: ['dsh:session-old-owner'], updatedAt: T - 5000 },
    { id: 't-other', title: '别的会话', status: 'doing', sessionId: 'session-other', updatedAt: T - 5000 },
  ]
  const r = inheritSessionLinksOnRollover(tasks, 'session-old-owner', 'session-new-owner', T)
  assert.equal(r.changed, 1)
  const live = r.tasks.find((t) => t.id === 't-live')
  assert.equal(live.sessionId, 'session-new-owner')
  assert.ok(live.sessionIds.includes('session-old-owner') && live.sessionIds.includes('session-new-owner'))
  assert.ok(live.sessionKeys.includes('dsh:session-new-owner') && live.sessionKeys.includes('dsh:session-old-owner'))
  assert.equal(live.updatedAt, T - 5000, 'link inheritance alone does not fake progress time')
  assert.equal(r.tasks.find((t) => t.id === 't-done').sessionId, 'session-old-owner')
  assert.equal(r.tasks.find((t) => t.id === 't-other').sessionId, 'session-other')
})

await ok('multi-task shared session: live evidence is broadcast to all active linked tasks, but board status/nextStep are not guessed; current doing beats stale result', () => {
  const T = new Date(2026, 11, 31, 15, 0, 0).getTime()
  const key = 'dsh:session-shared-active'; const sid = 'session-shared-active'
  const item = { id: 'wi:shared-active', title: '共享进展', status: 'continue', samples: ['正在推进新阶段'], nextSteps: ['建议下一步'], recentAt: T + 2000, agents: ['dsh'], roles: [], sessionKeys: [key], sessionIds: [sid] }
  const evidence = { [key]: { updatedAt: T + 2000, lastUserAt: T + 1500, lastUserText: '老板推进了新阶段', lastAssistantAt: T + 1900, lastAssistantText: '新阶段已开始', userSig: 'sig-new', state: 'continue', doing: '正在推进新阶段', result: '旧阶段已完成结果', nextStep: '继续新阶段验证' } }
  const tasks = [
    { id: 't-a', insightId: 'wi:shared-active', title: '任务A', status: 'review', source: 'agent', sessionId: sid, nextStep: 'A等验收', observedUserSig: 'sig-old', statusChangedAt: T - 1000, updatedAt: T - 1000 },
    { id: 't-b', insightId: 'wi:other', title: '任务B', status: 'doing', source: 'agent', sessionId: sid, nextStep: 'B继续', observedUserSig: 'sig-old', statusChangedAt: T - 1000, updatedAt: T - 1000 },
  ]
  const ap = applyProgressToTasks(tasks, [item], { touchedIds: ['wi:shared-active'], now: T + 3000, taskBindings: { 'wi:shared-active': 't-a' }, evidence, ambiguousSessions: new Set([key]) })
  const a = ap.tasks.find((t) => t.id === 't-a'); const b = ap.tasks.find((t) => t.id === 't-b')
  assert.equal(a.status, 'review', 'ambiguous session must not auto-reopen task A'); assert.equal(a.nextStep, 'A等验收')
  assert.equal(b.status, 'doing'); assert.equal(b.nextStep, 'B继续')
  assert.equal(a.observedResult, '正在推进新阶段', 'current doing must beat stale result while state=continue')
  assert.equal(b.observedResult, '正在推进新阶段', 'other active task also gets live evidence')
  assert.equal(b.latestUserText, '老板推进了新阶段')
  assert.equal(a.latestUserAt, T + 1500); assert.equal(b.latestUserAt, T + 1500)
  assert.ok(a.sessionKeys.includes(key) && b.sessionKeys.includes(key), 'both tasks get the shared session link')
  assert.equal(a.syncConflict?.ambiguous, true); assert.equal(b.syncConflict?.ambiguous, true)
  assert.ok(ap.autoLog.some((x) => x.taskId === 't-b' && x.ambiguous))
  // 歧义解除后（该会话只剩一张活跃任务）：老板新消息可自动恢复 waiting/review→doing；完成态优先 result
  const single = applyProgressToTasks([{ id: 't-single', insightId: 'wi:shared-active', title: '单任务', status: 'waiting', source: 'agent', sessionId: sid, nextStep: '等老板', observedUserSig: 'sig-old', statusChangedAt: T - 1000, updatedAt: T - 1000 }], [item], { touchedIds: ['wi:shared-active'], now: T + 3000, taskBindings: { 'wi:shared-active': 't-single' }, evidence, ambiguousSessions: new Set() })
  assert.equal(single.tasks[0].status, 'doing', 'waiting task reopens to doing on a fresh owner message when attribution is unambiguous')
  assert.equal(single.tasks[0].nextStep, '继续新阶段验证')
  assert.ok(!single.tasks[0].syncConflict)
  const doneEvidence = { [key]: { ...evidence[key], state: 'done', doing: '旧进行中描述', result: '本阶段完成结果', nextStep: '请老板验收' } }
  const done = applyProgressToTasks([{ id: 't-doneev', insightId: 'wi:shared-active', title: '待验收', status: 'doing', source: 'agent', sessionId: sid, nextStep: '推进中', observedUserSig: 'sig-new', statusChangedAt: T - 1000, updatedAt: T - 1000 }], [item], { touchedIds: ['wi:shared-active'], now: T + 3000, taskBindings: { 'wi:shared-active': 't-doneev' }, evidence: doneEvidence, ambiguousSessions: new Set() })
  assert.equal(done.tasks[0].status, 'review'); assert.equal(done.tasks[0].observedResult, '本阶段完成结果')
  assert.equal(done.tasks[0].nextStep, '请老板验收')
})

await ok('live evidence: new owner message reopens review/waiting immediately without LLM; pinned conflict; assistant activity recorded without auto-done', () => {
  const T = new Date(2026, 11, 31, 16, 0, 0).getTime()
  const s = sess('session-live', T, {
    agent: 'dsh', key: 'dsh:session-live', userCount: 3, userTexts: ['开始', '旧要求', '继续做新阶段'],
    lastUserAt: T - 3000, lastUserText: '继续做新阶段', lastAssistantAt: T - 1000, lastAssistantText: '收到，正在处理',
    assistantCount: 4, outcome: '', turnEndKind: '',
  })
  const sig = sessionUserSignal(s)
  assert.equal(liveTurnStateOfSession(s), 'running')
  assert.equal(liveTurnStateOfSession({ ...s, outcome: 'done' }), 'ended')
  assert.equal(liveTurnStateOfSession({ agent: 'opencode', stateHint: 'done', outcome: '' }), 'ended')
  const tasks = [
    { id: 't-live-review', title: '待验收任务', status: 'review', source: 'agent', sessionId: 'session-live', nextStep: '等老板验收', observedUserSig: 'old-sig', statusChangedAt: T - 60000, updatedAt: T - 60000 },
    { id: 't-live-pin', title: '锁定任务', status: 'review', source: 'agent', sessionId: 'session-live', nextStep: '锁定下一步', pinnedFields: ['status'], observedUserSig: 'old-sig', statusChangedAt: T - 60000, updatedAt: T - 60000 },
  ]
  // 两任务共享同一会话 → 歧义：只广播实况、不改状态
  const amb = applyLiveEvidenceToTasks(tasks, [s], T + 1000)
  const a1 = amb.tasks.find((t) => t.id === 't-live-review'); const p1 = amb.tasks.find((t) => t.id === 't-live-pin')
  assert.equal(a1.status, 'review'); assert.equal(p1.status, 'review')
  assert.equal(a1.latestUserText, '继续做新阶段'); assert.ok(a1.latestUserAt >= T - 3000)
  assert.equal(a1.liveTurnState, 'running'); assert.equal(a1.latestAssistantText, '收到，正在处理')
  assert.equal(a1.syncConflict?.ambiguous, true); assert.equal(p1.syncConflict?.ambiguous, true)
  assert.ok(a1.sessionKeys.includes('dsh:session-live'))
  // 单任务无歧义：老板新消息立即 review→doing（不等摘要）；中间态 liveUserSig 记录、observedUserSig 留给摘要层
  const one = applyLiveEvidenceToTasks([tasks[0]], [s], T + 1000).tasks[0]
  assert.equal(one.status, 'doing'); assert.equal(one.statusChangedAt, T + 1000); assert.equal(one.updatedAt, T + 1000)
  assert.equal(one.nextStep, '等老板验收', 'live layer does not overwrite nextStep; summary will refine it')
  assert.equal(one.liveUserSig, sig); assert.equal(one.observedUserSig, 'old-sig')
  assert.equal(one.liveAt, T); assert.equal(one.latestUserText, '继续做新阶段')
  // 无新老板消息（sig 已同步）→ 不再重复恢复；助手继续输出仅更新实况，不自动转 review/done
  const same = applyLiveEvidenceToTasks([{ ...one, status: 'review', statusChangedAt: T + 5000, updatedAt: T + 5000, liveUserSig: sig }], [s], T + 2000).tasks[0]
  assert.equal(same.status, 'review', 'same user signal does not repeatedly reopen')
  assert.equal(same.latestAssistantText, '收到，正在处理')
  assert.equal(same.liveTurnState, 'running')
  // pinned status blocks auto reopen and surfaces conflict
  const pinned = applyLiveEvidenceToTasks([tasks[1]], [s], T + 1000).tasks[0]
  assert.equal(pinned.status, 'review'); assert.ok(pinned.syncConflict.fields.includes('status'))
  assert.equal(pinned.latestUserText, '继续做新阶段')
})

await ok('opencode review regression: paused task with existing insightId is not frozen; summary still flows instead of unlinked', () => {
  const T = new Date(2026, 11, 31, 17, 0, 0).getTime()
  const s = sess('s-paused-merge', T, { title: '暂停任务会话' })
  const key = s.key
  const ledger = {
    items: [{ id: 'wi:paused-merge', title: '暂停任务', status: 'continue', groups: ['opencode::D:/proj'], samples: ['旧进展'], nextSteps: ['旧下一步'], recentAt: T - 60000, sessionCount: 1, sessionKeys: [key], sessionIds: [s.id], legacy: false, frozen: false }],
    sessionMeta: { [key]: { key, agent: 'opencode', id: s.id, title: s.title, cwd: s.cwd, updatedAt: T - 60000 } },
    sessions: { [key]: { fp: 'old-fp', state: 'continue', doing: '旧进展', nextStep: '旧下一步', result: '' } },
    sessionOwner: { [key]: 'wi:paused-merge' },
  }
  const cache = { [key]: { fp: fp(s), state: 'continue', doing: '暂停期间新进展', result: '', nextStep: '新下一步', updatedAt: T } }
  const tasks = [{ id: 'task-paused-merge', insightId: 'wi:paused-merge', title: '暂停任务', status: 'paused', nextStep: '等老板说继续', sessionId: s.id, sessionKeys: [key] }]
  const r = mergeProgressItems(ledger, [s], cache, T + 1000, { tasks })
  assert.equal(r.unlinked.length, 0, 'paused task with insightId must not be treated as frozen/unlinked')
  const it = r.ledger.items.find((x) => x.id === 'wi:paused-merge')
  assert.ok(it && it.sessionKeys.includes(key))
  assert.notEqual(r.ledger.sessions[key]?.fp, 'old-fp')
})

await ok('opencode review regression: owner signal is preserved while transition is blocked by ambiguity or status pin, then replayed after unblock', () => {
  const T = new Date(2026, 11, 31, 17, 10, 0).getTime()
  const key = 'dsh:session-hold-sig'; const sid = 'session-hold-sig'
  const item = { id: 'wi:hold-sig', title: '指纹保留', status: 'continue', samples: ['新进展'], nextSteps: ['继续新阶段'], recentAt: T + 2000, agents: ['dsh'], roles: [], sessionKeys: [key], sessionIds: [sid] }
  const evidence = { [key]: { updatedAt: T + 2000, lastUserAt: T + 1500, lastUserText: '继续新要求', lastAssistantAt: T + 1900, lastAssistantText: '开始执行', userSig: 'new-sig', state: 'continue', doing: '按新要求推进', result: '', nextStep: '继续新阶段' } }
  const pinnedTask = { id: 't-hold-pin', insightId: 'wi:hold-sig', title: '锁定任务', status: 'review', sessionId: sid, nextStep: '等你验收', observedUserSig: 'old-sig', liveUserSig: 'old-sig', pinnedFields: ['status'], updatedAt: T - 5000, statusChangedAt: T - 5000 }
  const p1 = applyProgressToTasks([pinnedTask], [item], { touchedIds: ['wi:hold-sig'], now: T + 3000, taskBindings: { 'wi:hold-sig': 't-hold-pin' }, evidence }).tasks[0]
  assert.equal(p1.status, 'review'); assert.equal(p1.syncConflict.fields.includes('status'), true)
  assert.equal(p1.observedUserSig, 'old-sig', 'blocked by status pin: owner fingerprint must stay unconsumed')
  assert.equal(p1.liveUserSig, 'old-sig')
  const p2 = applyProgressToTasks([{ ...p1, pinnedFields: [] }], [item], { touchedIds: ['wi:hold-sig'], now: T + 4000, taskBindings: { 'wi:hold-sig': 't-hold-pin' }, evidence }).tasks[0]
  assert.equal(p2.status, 'doing', 'same owner message reopens after pin is released')
  assert.equal(p2.nextStep, '继续新阶段')
  assert.equal(p2.observedUserSig, 'new-sig')
  assert.ok(!p2.syncConflict)
  // 歧义挡住：只广播实况并标待核实，指纹保留；解除歧义后同一证据可恢复。
  const tasks2 = [
    { id: 't-hold-a', insightId: 'wi:hold-sig', title: '任务A', status: 'review', sessionId: sid, sessionKeys: [key], nextStep: 'A等验收', observedUserSig: 'old-sig', liveUserSig: 'old-sig', updatedAt: T - 5000, statusChangedAt: T - 5000 },
    { id: 't-hold-b', insightId: 'wi:other', title: '任务B', status: 'doing', sessionId: sid, sessionKeys: [key], updatedAt: T - 5000 },
  ]
  const a1 = applyProgressToTasks(tasks2, [item], { touchedIds: ['wi:hold-sig'], now: T + 3000, taskBindings: { 'wi:hold-sig': 't-hold-a' }, evidence, ambiguousSessions: new Set([key]) }).tasks.find((t) => t.id === 't-hold-a')
  assert.equal(a1.status, 'review'); assert.equal(a1.syncConflict.ambiguous, true)
  assert.equal(a1.observedUserSig, 'old-sig', 'blocked by ambiguity: owner fingerprint stays')
  assert.equal(a1.liveUserSig, 'old-sig')
  const a2 = applyProgressToTasks([{ ...a1, sessionKeys: [key] }], [item], { touchedIds: ['wi:hold-sig'], now: T + 4000, taskBindings: { 'wi:hold-sig': 't-hold-a' }, evidence, ambiguousSessions: new Set() }).tasks[0]
  assert.equal(a2.status, 'doing', 'same message reopens once ambiguity clears')
  assert.ok(!a2.syncConflict)
})

await ok('opencode review regression: live layer preserves fingerprint under pin/ambiguity and replays it after unblock; multi-linked sessions all checked for ambiguity', () => {
  const T = new Date(2026, 11, 31, 17, 20, 0).getTime()
  const s1 = sess('session-ms-1', T + 1000, { agent: 'dsh', key: 'dsh:session-ms-1', userCount: 2, userTexts: ['旧要求', '新的老板要求'], lastUserAt: T + 900, lastUserText: '新的老板要求', lastAssistantAt: T + 950, lastAssistantText: '收到新要求', outcome: '' })
  const s2 = sess('session-ms-2', T, { agent: 'dsh', key: 'dsh:session-ms-2', userCount: 1, userTexts: ['另一条'], lastUserAt: T - 100, lastUserText: '另一条', outcome: 'aborted' })
  const sig1 = sessionUserSignal(s1)
  // liveTurnState 归一：DSH 任意非空终止（aborted/max-tokens/blocked）都归 ended，failed 保留 failed。
  for (const outcome of ['aborted', 'max-tokens', 'blocked', 'cancelled']) assert.equal(liveTurnStateOfSession({ ...s2, outcome }), 'ended')
  assert.equal(liveTurnStateOfSession({ ...s2, outcome: 'failed' }), 'failed')
  assert.equal(liveTurnStateOfSession({ ...s2, outcome: '' }), 'running')
  // A 同时关联 s1/s2，B 只关联 s2；最新会话是 s1（无歧义），但 s2 与 B 共享 → A 也必须标歧义并保留指纹。
  const aTask = { id: 't-ms-a', title: '多会话A', status: 'review', sessionId: 'session-ms-1', sessionIds: ['session-ms-1', 'session-ms-2'], sessionKeys: ['dsh:session-ms-1', 'dsh:session-ms-2'], nextStep: '等老板验收', observedUserSig: 'old-sig', liveUserSig: 'old-sig', updatedAt: T - 5000, statusChangedAt: T - 5000 }
  const bTask = { id: 't-ms-b', title: '共享B', status: 'doing', sessionId: 'session-ms-2', sessionIds: ['session-ms-2'], sessionKeys: ['dsh:session-ms-2'], updatedAt: T - 5000 }
  const r1 = applyLiveEvidenceToTasks([aTask, bTask], [s1, s2], T + 2000)
  const a1 = r1.tasks.find((t) => t.id === 't-ms-a'); const b1 = r1.tasks.find((t) => t.id === 't-ms-b')
  assert.equal(a1.status, 'review', 'shared older session blocks reopening even when newest session is unshared')
  assert.equal(a1.syncConflict?.ambiguous, true)
  assert.equal(b1.syncConflict?.ambiguous, true)
  assert.ok(a1.sessionKeys.includes('dsh:session-ms-1') && a1.sessionKeys.includes('dsh:session-ms-2'))
  assert.equal(a1.latestUserText, '新的老板要求', 'facts still merge across matched sessions')
  assert.equal(a1.liveUserSig, 'old-sig', 'ambiguous block keeps owner fingerprint')
  assert.equal(a1.liveTurnState, 'running', 'liveTurnState follows the newest matched session')
  // 解除共享（只剩 A 关联两会话）后重放同一份证据：A 恢复 doing 并消费指纹。
  const r2 = applyLiveEvidenceToTasks([a1], [s1, s2], T + 3000)
  const a2 = r2.tasks[0]
  assert.equal(a2.status, 'doing', 'same owner message reopens after ambiguity clears')
  assert.equal(a2.liveUserSig, sig1)
  assert.ok(!a2.syncConflict)
  // status 锁定挡住 realtime 恢复：冲突保留、指纹不消费；解锁后同一消息恢复。
  const pinned = applyLiveEvidenceToTasks([{ ...aTask, pinnedFields: ['status'] }, { ...bTask, status: 'done' }], [s1, s2], T + 2000).tasks.find((t) => t.id === 't-ms-a')
  assert.equal(pinned.status, 'review'); assert.ok(pinned.syncConflict.fields.includes('status'))
  assert.equal(pinned.liveUserSig, 'old-sig')
  const unpinned = applyLiveEvidenceToTasks([{ ...pinned, pinnedFields: [] }], [s1, s2], T + 3000).tasks[0]
  assert.equal(unpinned.status, 'doing'); assert.equal(unpinned.liveUserSig, sig1); assert.ok(!unpinned.syncConflict)
})

await ok('opencode review regression: new progress card carries live fields; live owner fingerprint not consumed when blocked (summary path)', () => {
  const T = new Date(2026, 11, 31, 17, 30, 0).getTime()
  const key = 'dsh:session-new-card'
  const items = [{ id: 'wi:new-card', title: '新卡实况', status: 'continue', groups: ['g-new'], summary: '在做', suggestion: '继续', samples: ['刚推进'], nextSteps: ['下一步'], recentAt: T, agents: ['dsh'], roles: [], sessionKeys: [key], sessionIds: ['session-new-card'] }]
  const evidence = { [key]: { updatedAt: T + 500, lastUserAt: T + 200, lastUserText: '老板新要求', lastAssistantAt: T + 450, lastAssistantText: '已开始', userSig: 'sig-card', state: 'continue', doing: '刚推进', result: '', nextStep: '下一步' } }
  const r = applyProgressToTasks([], items, { touchedIds: ['wi:new-card'], now: T + 600, evidence })
  const t = r.tasks[0]
  assert.equal(t.observedAt, T + 500); assert.equal(t.liveAt, T + 500)
  assert.equal(t.observedUserSig, 'sig-card'); assert.equal(t.liveUserSig, 'sig-card')
  assert.equal(t.liveUserSigs?.[key], 'sig-card', 'new card initializes per-session fingerprint map')
  assert.equal(t.latestUserAt, T + 200); assert.equal(t.latestUserText, '老板新要求')
  assert.equal(t.latestAssistantAt, T + 450); assert.equal(t.latestAssistantText, '已开始')
  assert.equal(t.latestActivityAt, T + 500)
})

await ok('live evidence sync: no LLM needed, saves live tasks/state and audit; assistant-only turn does not close a doing task', async () => {
  const { dir, store } = tmpStore()
  try {
    const T = new Date(2026, 11, 31, 16, 30, 0).getTime()
    const s = sess('session-live-sync', T, {
      agent: 'dsh', key: 'dsh:session-live-sync', title: '实时同步', userCount: 2, userTexts: ['要求'],
      lastUserAt: T - 20000, lastUserText: '按新要求继续', lastAssistantAt: T - 1000, lastAssistantText: '已完成第一步',
      assistantCount: 2, outcome: 'done', turnEndKind: 'stop',
    })
    store.saveTasks([{ id: 't-live-sync', title: '实时同步任务', status: 'doing', source: 'agent', agent: 'dsh', nextStep: '继续步骤', sessionId: 'session-live-sync', updatedAt: T - 60000, statusChangedAt: T - 60000 }])
    store.saveState({ ...store.loadState(), liveEvidence: null })
    const audits = []
    const r = await runLiveEvidenceSync({ store, settings: store.loadSettings(), now: T, collect: async () => ({ sessions: [s] }), audit: (e) => audits.push(e) })
    assert.equal(r.ok, true); assert.equal(r.changed, 1); assert.equal(r.scanned, 1)
    const t = store.loadTasks().find((x) => x.id === 't-live-sync')
    assert.equal(t.status, 'doing', 'assistant activity alone never auto-closes a task')
    assert.equal(t.latestUserText, '按新要求继续'); assert.equal(t.latestAssistantText, '已完成第一步')
    assert.equal(t.liveTurnState, 'ended'); assert.equal(t.liveAt, T)
    assert.ok(t.sessionKeys.includes('dsh:session-live-sync'))
    assert.ok(audits.some((a) => a.type === 'task_live_observed' && a.taskId === 't-live-sync' && a.assistantUpdated))
    assert.equal(store.loadState().liveEvidence.lastChanged, 1)
    assert.equal(typeof r.ownerEvents, 'number')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

await ok('opencode round2 P1-A: blocked owner message auto-replays after ambiguity clears even with no sessions in 10-minute lookback', async () => {
  const { dir, store } = tmpStore()
  try {
    const T = new Date(2026, 11, 31, 18, 0, 0).getTime()
    const s = sess('s-blocked-replay', T, { agent: 'dsh', key: 'dsh:s-blocked-replay', userCount: 2, userTexts: ['旧要求', '继续新的阶段'], lastUserAt: T, lastUserText: '继续新的阶段', lastAssistantAt: T + 1000, lastAssistantText: '开始处理', outcome: '' })
    const baseA = { id: 't-blocked-a', title: '共享阻塞A', status: 'review', sessionId: s.id, sessionIds: [s.id], sessionKeys: [s.key], nextStep: '等老板验收', observedUserSig: 'old-sig', liveUserSig: 'old-sig', updatedAt: T - 60000, statusChangedAt: T - 60000 }
    const baseB = { id: 't-blocked-b', title: '共享阻塞B', status: 'doing', sessionId: s.id, sessionIds: [s.id], sessionKeys: [s.key], updatedAt: T - 60000, statusChangedAt: T - 60000 }
    store.saveTasks([baseA, baseB])
    const first = applyLiveEvidenceToTasks([baseA, baseB], [s], T + 2000)
    const a1 = first.tasks.find((t) => t.id === 't-blocked-a')
    assert.equal(a1.status, 'review'); assert.equal(a1.syncConflict?.ambiguous, true)
    assert.equal(a1.pendingOwnerSig, sessionUserSignal(s), 'blocked owner message is persisted on task')
    assert.equal(a1.liveUserSig, 'old-sig')
    // 阻塞期间重复 tick 同一消息不应重复产生 ownerNew/审计噪声。
    const again = applyLiveEvidenceToTasks(first.tasks, [s], T + 3000)
    assert.equal(again.changed, 0)
    assert.equal(again.autoLog.filter((x) => x.ownerNew).length, 0)
    assert.equal(again.tasks.find((t) => t.id === 't-blocked-a').pendingOwnerSig, sessionUserSignal(s))
    // B 完成（歧义解除）；11 分钟后会话已不在 live 10 分钟回看窗口，collect 返回空。
    store.saveTasks(first.tasks.map((t) => t.id === 't-blocked-b' ? { ...t, status: 'done', statusChangedAt: T + 3000 } : t))
    const audits = []
    const later = T + 11 * 60000
    const r = await runLiveEvidenceSync({
      store, settings: store.loadSettings(), now: later,
      collect: async () => ({ sessions: [] }), audit: (e) => audits.push(e),
    })
    assert.equal(r.ok, true); assert.equal(r.scanned, 0); assert.ok(r.changed >= 1)
    const a2 = store.loadTasks().find((t) => t.id === 't-blocked-a')
    assert.equal(a2.status, 'doing', 'pending owner message replays after ambiguity clears without new session events')
    assert.equal(a2.syncConflict || '', '', 'synthetic ambiguity conflict is cleared')
    assert.equal(a2.pendingOwnerSig, undefined)
    assert.equal(a2.liveUserSig, sessionUserSignal(s)); assert.equal(a2.observedUserSig, sessionUserSignal(s))
    assert.ok(a2.nextStep.includes('继续新的阶段'))
    assert.ok(a2.statusChangedAt >= later)
    assert.ok(audits.some((e) => e.type === 'task_live_observed' && e.taskId === 't-blocked-a' && e.pendingReplay && e.statusChanged))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

await ok('opencode round2 P1-A/P2-B: status pin release replays pending owner message; switching newest linked session without new user message does not reopen', async () => {
  const { dir, store } = tmpStore()
  try {
    const T = new Date(2026, 11, 31, 18, 10, 0).getTime()
    const s = sess('s-pin-replay', T, { agent: 'dsh', key: 'dsh:s-pin-replay', userCount: 2, userTexts: ['旧要求', '继续解锁后任务'], lastUserAt: T, lastUserText: '继续解锁后任务', lastAssistantAt: T + 1000, lastAssistantText: '处理中', outcome: '' })
    const pinned = { id: 't-pin-replay', title: '锁定待重放', status: 'review', sessionId: s.id, sessionIds: [s.id], sessionKeys: [s.key], nextStep: '等验收', pinnedFields: ['status'], observedUserSig: 'old-sig', liveUserSig: 'old-sig', updatedAt: T - 60000, statusChangedAt: T - 60000 }
    store.saveTasks([pinned])
    const blocked = applyLiveEvidenceToTasks([pinned], [s], T + 2000).tasks[0]
    assert.equal(blocked.status, 'review'); assert.equal(blocked.syncConflict.fields.includes('status'), true)
    assert.equal(blocked.pendingOwnerSig, sessionUserSignal(s))
    store.saveTasks([{ ...blocked, pinnedFields: [] }])
    const r = await runLiveEvidenceSync({ store, settings: store.loadSettings(), now: T + 11 * 60000, collect: async () => ({ sessions: [] }), audit: () => {} })
    assert.equal(r.ok, true); assert.ok(r.changed >= 1)
    const replayed = store.loadTasks().find((t) => t.id === 't-pin-replay')
    assert.equal(replayed.status, 'doing', 'same owner message replays after status pin is removed')
    assert.equal(replayed.syncConflict || '', '')
    assert.equal(replayed.liveUserSig, sessionUserSignal(s))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  // P2-B：任务关联 m1/m2；m1 的指纹已被记录，仅 m2 助手活动使 m2 更新，不产生 ownerNew。
  const T = new Date(2026, 11, 31, 18, 20, 0).getTime()
  const m1 = sess('m1', T, { agent: 'dsh', key: 'dsh:m1', userCount: 2, userTexts: ['旧1'], lastUserAt: T - 5000, lastUserText: '旧1', lastAssistantAt: T - 1000, lastAssistantText: 'm1 活动', outcome: '' })
  const m2old = sess('m2', T - 2000, { agent: 'dsh', key: 'dsh:m2', userCount: 1, userTexts: ['旧2'], lastUserAt: T - 100000, lastUserText: '旧2', lastAssistantAt: T - 100000, lastAssistantText: '旧助手', outcome: '' })
  const sig1 = sessionUserSignal(m1)
  const taskM = { id: 't-multi-no-false', title: '多会话不误开', status: 'review', sessionId: 'm1', sessionIds: ['m1', 'm2'], sessionKeys: ['dsh:m1', 'dsh:m2'], nextStep: '等验收', observedUserSig: sig1, liveUserSig: sig1, liveUserSigs: { 'dsh:m1': sig1, 'dsh:m2': sessionUserSignal(m2old) }, updatedAt: T, statusChangedAt: T }
  const m2newer = { ...m2old, updatedAt: T + 5000 } // 只是助手活动更新，lastUserAt 仍旧
  const noNew = applyLiveEvidenceToTasks([taskM], [m1, m2newer], T + 6000).tasks[0]
  assert.equal(noNew.status, 'review', 'switching newest session without a new user message must not reopen')
  assert.equal(noNew.liveUserSig, sig1)
  assert.equal(noNew.liveUserSigs['dsh:m2'], sessionUserSignal(m2old))
  // m2 真有新用户消息（指纹变化）→ 恢复 doing
  const m2real = { ...m2newer, userCount: 2, userTexts: ['旧2', 'm2 新要求'], lastUserAt: T + 7000, lastUserText: 'm2 新要求' }
  const reopened = applyLiveEvidenceToTasks([noNew], [m1, m2real], T + 8000).tasks[0]
  assert.equal(reopened.status, 'doing', 'a real new user message in a linked session does reopen')
  assert.equal(reopened.liveUserSigs['dsh:m2'], sessionUserSignal(m2real))
})

await ok('opencode round3 P1-1/P1-2/P2-1: summary syncs liveUserSigs, no-map multi-session scalar does not misfire, manual edit invalidates stale pending', () => {
  const T = new Date(2026, 11, 31, 19, 0, 0).getTime()
  const s1 = sess('sum-m1', T + 2000, { agent: 'dsh', key: 'dsh:sum-m1', userCount: 2, userTexts: ['旧', '新要求'], lastUserAt: T + 1800, lastUserText: '新要求', lastAssistantAt: T + 1900, lastAssistantText: '处理中', outcome: '' })
  const s2 = sess('sum-m2', T + 1000, { agent: 'dsh', key: 'dsh:sum-m2', userCount: 1, userTexts: ['m2旧'], lastUserAt: T - 100000, lastUserText: 'm2旧', lastAssistantAt: T - 90000, lastAssistantText: 'm2旧助手', outcome: '' })
  const sig1 = sessionUserSignal(s1); const sig2 = sessionUserSignal(s2)
  const item = { id: 'wi:sum-m', title: '多会话摘要', status: 'continue', samples: ['新进展'], nextSteps: ['继续'], recentAt: T + 2000, agents: ['dsh'], roles: [], sessionKeys: [s1.key, s2.key], sessionIds: [s1.id, s2.id] }
  const evidence = {
    [s1.key]: { updatedAt: T + 2000, lastUserAt: T + 1800, lastUserText: '新要求', userSig: sig1, state: 'continue', doing: '新进展', nextStep: '继续' },
    [s2.key]: { updatedAt: T + 1000, lastUserAt: T - 100000, lastUserText: 'm2旧', userSig: sig2, state: 'continue', doing: '旧进展', nextStep: '继续' },
  }
  const task = { id: 't-sum-m', insightId: 'wi:sum-m', title: '多会话摘要', status: 'review', nextStep: '等验收', sessionId: s1.id, sessionIds: [s1.id, s2.id], sessionKeys: [s1.key, s2.key], observedUserSig: 'old-scalar', liveUserSig: 'old-scalar', liveUserSigs: { [s1.key]: 'old-sig1', [s2.key]: sig2 }, updatedAt: T - 5000, statusChangedAt: T - 5000 }
  const ap = applyProgressToTasks([task], [item], { touchedIds: ['wi:sum-m'], now: T + 3000, taskBindings: { 'wi:sum-m': 't-sum-m' }, evidence }).tasks[0]
  assert.equal(ap.status, 'doing')
  assert.equal(ap.liveUserSigs[s1.key], sig1, 'summary updates per-session fingerprint map for consumed evidence')
  assert.equal(ap.liveUserSigs[s2.key], sig2)
  // 老板随后把任务改回 review；再次实时同步同一证据不得因旧 map 误改回 doing。
  const backToReview = { ...ap, status: 'review', nextStep: '人工验收', updatedAt: T + 4000, statusChangedAt: T + 4000 }
  const live = applyLiveEvidenceToTasks([backToReview], [s1, s2], T + 5000)
  assert.equal(live.tasks[0].status, 'review')
  assert.equal(live.autoLog.filter((x) => x.ownerNew).length, 0)
  // 无 liveUserSigs map 的历史/新任务多会话：标量是 m2 指纹，m1 指纹不同也不能误判旧 m1 为新消息。
  const noMap = { id: 't-nomap', title: '无map多会话', status: 'review', sessionId: s1.id, sessionIds: [s1.id, s2.id], sessionKeys: [s1.key, s2.key], observedUserSig: sig2, liveUserSig: sig2, updatedAt: T + 2500, statusChangedAt: T + 2500 }
  const noMapRes = applyLiveEvidenceToTasks([noMap], [s1, s2], T + 3000).tasks[0]
  assert.equal(noMapRes.status, 'review', 'no-map multi-session must not compare scalar against the wrong session')
  // 人工把 review+pending 改成 paused/nextStep 并清 pin：陈旧 pending 直接作废，不自动恢复/覆盖。
  const manual = { id: 't-manual-pause', title: '人工暂停', status: 'paused', nextStep: 'manual pause', pinnedFields: [], syncConflict: '', sessionId: s1.id, sessionKeys: [s1.key], pendingOwnerSig: sig1, pendingOwnerAt: T, pendingOwnerNextStep: 'old next', pendingOwnerText: '新要求', updatedAt: T + 5000, statusChangedAt: T + 5000, observedUserSig: sig1, liveUserSig: sig1 }
  const manualRes = applyLiveEvidenceToTasks([manual], [], T + 6000)
  const m = manualRes.tasks[0]
  assert.equal(m.status, 'paused'); assert.equal(m.nextStep, 'manual pause')
  assert.equal(m.pendingOwnerSig, undefined, 'stale pending cleared')
  assert.equal(manualRes.autoLog.filter((x) => x.ownerNew).length, 0)
})

await ok('opencode round4 P1-1/P1-2/P1-3: manual edit consumes fingerprint + timestamp guard; summary per-session owner detection; status-pin hold keeps fresh pending and replays', () => {
  const T = new Date(2026, 11, 31, 20, 0, 0).getTime()
  const s = sess('s-r4-manual', T, { agent: 'dsh', key: 'dsh:s-r4-manual', userCount: 2, userTexts: ['旧', '新要求'], lastUserAt: T, lastUserText: '新要求', lastAssistantAt: T - 1000, lastAssistantText: '旧助手', outcome: '' })
  const sig = sessionUserSignal(s)
  // 人工暂停/改下一步（index 路径调用 consumePendingOwner）后，带真实会话证据的 live tick 不得重开。
  const task = { id: 't-r4-manual-edit', advancePolicy: 'auto', status: 'review', sessionId: s.id, sessionIds: [s.id], sessionKeys: [s.key], nextStep: '等验收', liveUserSigs: { [s.key]: 'old-sig' }, observedUserSig: 'old-sig', liveUserSig: 'old-sig', pendingOwnerSig: sig, pendingOwnerSessionKey: s.key, pendingOwnerAt: T + 1000, pendingOwnerText: '新要求', pendingOwnerNextStep: '新 next', updatedAt: T - 5000, statusChangedAt: T - 5000 }
  consumePendingOwner(task)
  Object.assign(task, { status: 'paused', nextStep: 'manual pause', updatedAt: T + 5000, statusChangedAt: T + 5000, pinnedFields: [], syncConflict: '' })
  const live1 = applyLiveEvidenceToTasks([task], [s], T + 6000)
  assert.equal(live1.tasks[0].status, 'paused', 'manual pause + consumed fingerprint stays paused under real session evidence')
  assert.equal(live1.tasks[0].nextStep, 'manual pause')
  assert.equal(live1.tasks[0].updatedAt, T + 5000)
  assert.equal(live1.autoLog.filter((x) => x.ownerNew).length, 0)
  // 即使 map 未消费（旧状态/外部改卡），lastUserAt 早于人工改卡时间也不能凭 map 差异重开。
  const taskOldMap = { ...task, liveUserSigs: { [s.key]: 'old-sig' }, observedUserSig: 'old-sig', liveUserSig: 'old-sig' }
  const live2 = applyLiveEvidenceToTasks([taskOldMap], [s], T + 6000)
  assert.equal(live2.tasks[0].status, 'paused')
  assert.equal(live2.tasks[0].nextStep, 'manual pause')
  assert.equal(live2.autoLog.filter((x) => x.ownerNew).length, 0)

  // P1-2 摘要层多会话：仅助手活动更新最新会话，指纹 map 完整且均未变 → 不能 ownerNew / 改 doing / 改 nextStep。
  const m1 = sess('sumr4-m1', T + 1000, { agent: 'dsh', key: 'dsh:sumr4-m1', userCount: 1, userTexts: ['m1旧'], lastUserAt: T - 50000, lastUserText: 'm1旧', lastAssistantAt: T - 50000, lastAssistantText: 'old a1', outcome: 'done' })
  const m2 = sess('sumr4-m2', T + 4000, { agent: 'dsh', key: 'dsh:sumr4-m2', userCount: 1, userTexts: ['m2旧'], lastUserAt: T - 60000, lastUserText: 'm2旧', lastAssistantAt: T + 4000, lastAssistantText: '助手只做了新活', outcome: 'done' })
  const sigM1 = sessionUserSignal(m1); const sigM2 = sessionUserSignal(m2)
  const item = { id: 'wi:sumr4', title: '摘要多会话', status: 'continue', samples: ['摘要新进展'], nextSteps: ['摘要建议下一步'], recentAt: T + 4000, agents: ['dsh'], roles: [], sessionKeys: [m1.key, m2.key], sessionIds: [m1.id, m2.id] }
  const ev = {
    [m1.key]: { updatedAt: T + 1000, lastUserAt: T - 50000, lastUserText: 'm1旧', lastAssistantAt: T - 50000, lastAssistantText: 'old a1', userSig: sigM1, state: 'continue', doing: 'm1旧进展', nextStep: 'm1建议' },
    [m2.key]: { updatedAt: T + 4000, lastUserAt: T - 60000, lastUserText: 'm2旧', lastAssistantAt: T + 4000, lastAssistantText: '助手只做了新活', userSig: sigM2, state: 'continue', doing: '摘要新进展', nextStep: '摘要建议下一步' },
  }
  const tSum = { id: 't-r4-summary', advancePolicy: 'auto', insightId: 'wi:sumr4', title: '摘要多会话', status: 'review', nextStep: '等人工验收', sessionId: m1.id, sessionIds: [m1.id, m2.id], sessionKeys: [m1.key, m2.key], liveUserSigs: { [m1.key]: sigM1, [m2.key]: sigM2 }, observedUserSig: sigM1, liveUserSig: sigM1, latestUserAt: T - 50000, latestAssistantAt: T - 50000, updatedAt: T - 2000, statusChangedAt: T - 2000 }
  const sumRes = applyProgressToTasks([tSum], [item], { touchedIds: ['wi:sumr4'], now: T + 5000, taskBindings: { 'wi:sumr4': 't-r4-summary' }, evidence: ev, settings: AUTO_SETTINGS }).tasks[0]
  assert.equal(sumRes.status, 'review', 'assistant-only newest session must not reopen review')
  assert.equal(sumRes.nextStep, '等人工验收', 'formal nextStep must not be overwritten without new owner message')
  assert.equal(sumRes.updatedAt, T - 2000)
  assert.equal(sumRes.observedResult, '摘要新进展')
  assert.ok(!sumRes.liveUserSigs[m2.key] || sumRes.liveUserSigs[m2.key] === sigM2)

  // P1-3 waiting + status pin：摘要 hold 更新实况/记录 pendingAt=now，不把下一 tick 误判陈旧；解锁后重放新下一步。
  const sp = sess('slot-r4', T, { agent: 'dsh', key: 'dsh:slot-r4', userCount: 2, userTexts: ['旧', '新要求'], lastUserAt: T - 100, lastUserText: '新要求', lastAssistantAt: T - 50, lastAssistantText: '处理', outcome: '' })
  const sigP = sessionUserSignal(sp)
  const itemP = { id: 'wi:slotr4', title: '锁定等待', status: 'continue', samples: ['新进展'], nextSteps: ['new next'], recentAt: T, agents: ['dsh'], roles: [], sessionKeys: [sp.key], sessionIds: [sp.id] }
  const evP = { [sp.key]: { updatedAt: T, lastUserAt: T - 100, lastUserText: '新要求', lastAssistantAt: T - 50, lastAssistantText: '处理', userSig: sigP, state: 'continue', doing: '新进展', nextStep: 'new next' } }
  const tWait = { id: 't-r4-waitpin', advancePolicy: 'auto', insightId: 'wi:slotr4', title: '锁定等待', status: 'waiting', pinnedFields: ['status'], nextStep: '旧下一步', observedUserSig: 'old-scalar', liveUserSig: 'old-scalar', sessionId: sp.id, sessionIds: [sp.id], sessionKeys: [sp.key], updatedAt: T - 5000, statusChangedAt: T - 5000 }
  const hold = applyProgressToTasks([tWait], [itemP], { touchedIds: ['wi:slotr4'], now: T + 1000, taskBindings: { 'wi:slotr4': 't-r4-waitpin' }, evidence: evP, settings: AUTO_SETTINGS }).tasks[0]
  assert.equal(hold.status, 'waiting'); assert.equal(hold.nextStep, '旧下一步', 'blocked status must not rewrite formal nextStep')
  assert.equal(hold.pendingOwnerSig, sigP); assert.equal(hold.pendingOwnerSessionKey, sp.key); assert.equal(hold.pendingOwnerAt, T + 1000)
  assert.equal(hold.updatedAt, T - 5000)
  const holdNext = applyLiveEvidenceToTasks([hold], [], T + 2000, AUTO_SETTINGS).tasks[0]
  assert.equal(holdNext.pendingOwnerSig, sigP, 'fresh pending survives next tick despite status pin')
  assert.equal(holdNext.status, 'waiting')
  const holdLive = applyLiveEvidenceToTasks([holdNext], [sp], T + 3000, AUTO_SETTINGS)
  assert.equal(holdLive.autoLog.filter((x) => x.ownerNew && !x.pendingReplay).length, 0, 'blocked pending not re-audited every tick')
  assert.equal(holdLive.tasks[0].pendingOwnerSig, sigP)
  const unlocked = applyLiveEvidenceToTasks([{ ...holdLive.tasks[0], pinnedFields: [] }], [], T + 11 * 60000, AUTO_SETTINGS).tasks[0]
  assert.equal(unlocked.status, 'doing', 'fresh pending replays after unpin beyond 10-minute lookback')
  assert.equal(unlocked.nextStep, 'new next')
  assert.equal(unlocked.pendingOwnerSig, undefined)
  assert.ok(!unlocked.syncConflict || !(unlocked.syncConflict.fields || []).includes('status'))

  // P2-3 摘要 hold 的 pendingOwnerSessionKey 指向真正产生指纹的会话（最新证据 m2），而不是 sk[0]。
  const h1 = sess('hold-m1', T + 1000, { agent: 'dsh', key: 'dsh:hold-m1', userCount: 1, userTexts: ['h1旧'], lastUserAt: T - 90000, lastUserText: 'h1旧', lastAssistantAt: T - 90000, lastAssistantText: 'h1a', outcome: 'done' })
  const h2 = sess('hold-m2', T + 3000, { agent: 'dsh', key: 'dsh:hold-m2', userCount: 2, userTexts: ['h2旧', 'h2新要求'], lastUserAt: T + 2500, lastUserText: 'h2新要求', lastAssistantAt: T + 3000, lastAssistantText: 'h2a', outcome: '' })
  const hSig1 = sessionUserSignal(h1); const hSig2Old = 'old-h2-sig'; const hSig2New = sessionUserSignal(h2)
  const itemH = { id: 'wi:holdr4', title: '多会话锁定', status: 'continue', samples: ['新进展'], nextSteps: ['新下一步'], recentAt: T + 3000, agents: ['dsh'], roles: [], sessionKeys: [h1.key, h2.key], sessionIds: [h1.id, h2.id] }
  const evH = {
    [h1.key]: { updatedAt: T + 1000, lastUserAt: T - 90000, lastUserText: 'h1旧', lastAssistantAt: T - 90000, lastAssistantText: 'h1a', userSig: hSig1, state: 'continue', doing: 'h1进展', nextStep: 'h1下一步' },
    [h2.key]: { updatedAt: T + 3000, lastUserAt: T + 2500, lastUserText: 'h2新要求', lastAssistantAt: T + 3000, lastAssistantText: 'h2a', userSig: hSig2New, state: 'continue', doing: '新进展', nextStep: '新下一步' },
  }
  const tHold = { id: 't-r4-holdkey', advancePolicy: 'auto', insightId: 'wi:holdr4', title: '多会话锁定', status: 'review', pinnedFields: ['status'], nextStep: '等验收', sessionId: h1.id, sessionIds: [h1.id, h2.id], sessionKeys: [h1.key, h2.key], liveUserSigs: { [h1.key]: hSig1, [h2.key]: hSig2Old }, observedUserSig: hSig1, liveUserSig: hSig1, updatedAt: T - 1000, statusChangedAt: T - 1000 }
  const held = applyProgressToTasks([tHold], [itemH], { touchedIds: ['wi:holdr4'], now: T + 4000, taskBindings: { 'wi:holdr4': 't-r4-holdkey' }, evidence: evH, settings: AUTO_SETTINGS }).tasks[0]
  assert.equal(held.pendingOwnerSig, hSig2New)
  assert.equal(held.pendingOwnerSessionKey, h2.key, 'pending key must match the session that produced pendingOwnerSig')
  assert.equal(held.liveUserSigs[h2.key], hSig2Old, 'blocked owner session fingerprint stays old in map')
  const heldReplay = applyLiveEvidenceToTasks([{ ...held, pinnedFields: [] }], [], T + 11 * 60000, AUTO_SETTINGS).tasks[0]
  assert.equal(heldReplay.status, 'doing')
  assert.equal(heldReplay.liveUserSigs[h2.key], hSig2New)
  assert.equal(heldReplay.liveUserSigs[h1.key], hSig1)
})

await ok('opencode round4 P2-1/P2-2: no-map multi-session opencode anchor detects real new owner message; manual/observe only update evidence, manual paths consume pending', () => {
  const T = new Date(2026, 11, 31, 20, 30, 0).getTime()
  const o1New = sess('oc-r4-1', T, { agent: 'opencode', key: 'opencode:oc-r4-1', userCount: 2, userTexts: ['旧需求', 'real new demand'], lastUserAt: 0, lastUserText: 'real new demand', outcome: 'done' })
  const o1Old = { ...o1New, userCount: 1, userTexts: ['旧需求'], lastUserText: '旧需求' }
  const o2 = sess('oc-r4-2', T - 1000, { agent: 'opencode', key: 'opencode:oc-r4-2', userCount: 1, userTexts: ['m2 old'], lastUserAt: 0, lastUserText: 'm2 old', outcome: 'done' })
  const oldSig = sessionUserSignal(o1Old)
  const tOc = { id: 't-r4-oc', advancePolicy: 'auto', title: 'opencode多会话无map', status: 'review', sessionId: o1New.id, sessionIds: [o1New.id, o2.id], sessionKeys: [o1New.key, o2.key], observedUserSig: oldSig, liveUserSig: oldSig, updatedAt: T - 50000, statusChangedAt: T - 50000 }
  const ocRes = applyLiveEvidenceToTasks([tOc], [o1New, o2], T + 1000, AUTO_SETTINGS).tasks[0]
  assert.equal(ocRes.status, 'doing', 'anchor session scalar comparison must catch real new message even with lastUserAt=0')
  assert.equal(ocRes.liveUserSigs[o1New.key], sessionUserSignal(o1New))

  // manual/observe：live 与摘要都不自动改状态/下一步/不 pending；只更新实况与指纹表。
  const s = sess('s-r4-policy', T, { agent: 'dsh', key: 'dsh:s-r4-policy', userCount: 2, userTexts: ['旧', '继续'], lastUserAt: T, lastUserText: '继续', lastAssistantAt: T + 100, lastAssistantText: '完成', outcome: 'done' })
  const sig = sessionUserSignal(s)
  for (const policy of ['manual', 'observe']) {
    const tLive = { id: 't-r4-live-' + policy, advancePolicy: policy, title: '策略门控', status: 'review', nextStep: '人工下一步', sessionId: s.id, sessionIds: [s.id], sessionKeys: [s.key], observedUserSig: 'old', liveUserSig: 'old', updatedAt: T - 1000, statusChangedAt: T - 1000 }
    const lr = applyLiveEvidenceToTasks([tLive], [s], T + 2000, AUTO_SETTINGS).tasks[0]
    assert.equal(lr.status, 'review', policy + ' live must not auto reopen')
    assert.equal(lr.nextStep, '人工下一步')
    assert.equal(lr.pendingOwnerSig, undefined)
    assert.equal(lr.liveUserSigs[s.key], sig, policy + ' live still consumes evidence fingerprint')
    assert.equal(lr.latestUserText, '继续')
    const item = { id: 'wi:r4-' + policy, title: '策略门控', status: 'done', samples: ['完成'], nextSteps: ['新下一步'], recentAt: T + 200, agents: ['dsh'], roles: [], sessionKeys: [s.key], sessionIds: [s.id] }
    const ev = { [s.key]: { updatedAt: T + 200, lastUserAt: T, lastUserText: '继续', lastAssistantAt: T + 100, lastAssistantText: '完成', userSig: sig, state: 'done', doing: '完成', nextStep: '新下一步' } }
    const tSum = { id: 't-r4-sum-' + policy, advancePolicy: policy, insightId: 'wi:r4-' + policy, title: '策略门控', status: 'doing', nextStep: '人工下一步', sessionId: s.id, sessionIds: [s.id], sessionKeys: [s.key], observedUserSig: 'old', liveUserSig: 'old', updatedAt: T - 1000, statusChangedAt: T - 1000 }
    const sr = applyProgressToTasks([tSum], [item], { touchedIds: ['wi:r4-' + policy], now: T + 3000, taskBindings: { ['wi:r4-' + policy]: 't-r4-sum-' + policy }, evidence: ev, settings: AUTO_SETTINGS }).tasks[0]
    assert.equal(sr.status, 'doing', policy + ' summary must not auto change status')
    assert.equal(sr.nextStep, '人工下一步')
    assert.equal(sr.pendingOwnerSig, undefined)
    assert.equal(sr.observedResult, '完成')
    assert.equal(sr.liveUserSigs[s.key], sig)
  }
  // manual/observe 任务的遗留 pending 被消费丢弃，不重放；人工改策略后的状态不被旧消息改回。
  const tManualPending = { id: 't-r4-manual-pending', advancePolicy: 'manual', title: '手动遗留pending', status: 'paused', nextStep: 'manual pause', pendingOwnerSig: sig, pendingOwnerAt: T, pendingOwnerSessionKey: s.key, pendingOwnerNextStep: '旧建议', sessionId: s.id, sessionIds: [s.id], sessionKeys: [s.key], observedUserSig: 'old', liveUserSig: 'old', updatedAt: T + 5000, statusChangedAt: T + 5000 }
  const mr = applyLiveEvidenceToTasks([tManualPending], [], T + 6000, AUTO_SETTINGS).tasks[0]
  assert.equal(mr.status, 'paused'); assert.equal(mr.nextStep, 'manual pause')
  assert.equal(mr.pendingOwnerSig, undefined)
  assert.equal(mr.liveUserSigs[s.key], sig)
})

await ok('opencode round5 P1-1/P1-2/P2-1: pin unlock keeps pending; opencode no-timestamp slap guard blocks old message; manual summary consume keeps pending fingerprint', () => {
  const T = new Date(2026, 11, 31, 21, 0, 0).getTime()
  // P1-1：模拟人工 tool update pinnedFields:[]（保留 pending 并刷新捕获时间=upsert updatedAt），之后无会话证据仍能重放。
  const sU = sess('unlock-r5', T, { agent: 'dsh', key: 'dsh:unlock-r5', userCount: 2, userTexts: ['旧', '继续'], lastUserAt: T, lastUserText: '继续', lastAssistantAt: T, lastAssistantText: '收到', outcome: '' })
  const sigU = sessionUserSignal(sU)
  const blocked = { id: 't-r5-unlock', advancePolicy: 'auto', title: '解锁重放', status: 'review', pinnedFields: ['status'], nextStep: '等验收', sessionId: sU.id, sessionIds: [sU.id], sessionKeys: [sU.key], observedUserSig: 'old', liveUserSig: 'old', liveUserSigs: { [sU.key]: 'old' }, pendingOwnerSig: sigU, pendingOwnerAt: T, pendingOwnerSessionKey: sU.key, pendingOwnerText: '继续', pendingOwnerNextStep: '继续下一步', updatedAt: T - 5000, statusChangedAt: T - 5000 }
  const unlockedByTool = { ...blocked, pinnedFields: [], updatedAt: T + 5000, pendingOwnerAt: T + 5000 }
  const rr = applyLiveEvidenceToTasks([unlockedByTool], [], T + 11 * 60000, AUTO_SETTINGS).tasks[0]
  assert.equal(rr.status, 'doing', 'pinnedFields:[] unlock must keep pending and replay later without sessions')
  assert.equal(rr.nextStep, '继续下一步')

  // P1-2：opencode 会话有真实 lastUserAt（早于人工暂停）但 updatedAt 因助手活动较新，人工暂停后旧消息不能重开。
  const ocOld = sess('oc-r5-old', T + 5000, { agent: 'opencode', key: 'opencode:oc-r5-old', userCount: 2, userTexts: ['旧', '旧新消息'], lastUserAt: T, lastUserText: '旧新消息', outcome: 'done' })
  const ocTask = { id: 't-r5-ocpause', advancePolicy: 'auto', title: 'opencode人工暂停', status: 'paused', nextStep: 'manual pause', sessionId: ocOld.id, sessionIds: [ocOld.id], sessionKeys: [ocOld.key], observedUserSig: 'old', liveUserSig: 'old', liveUserSigs: { [ocOld.key]: 'old' }, updatedAt: T + 5000, statusChangedAt: T + 5000 }
  const ocLive = applyLiveEvidenceToTasks([ocTask], [ocOld], T + 6000, AUTO_SETTINGS)
  assert.equal(ocLive.tasks[0].status, 'paused', 'opencode old message before manual pause must not reopen even with newer assistant updatedAt')
  assert.equal(ocLive.tasks[0].nextStep, 'manual pause')
  assert.equal(ocLive.autoLog.filter((x) => x.ownerNew).length, 0)
  // 无 lastUserAt 兜底：会话 updatedAt <= 看板最近变更时间，也不视为新消息。
  const ocNoTs = { ...ocOld, lastUserAt: 0, updatedAt: T + 5000 }
  const ocTask2 = { ...ocTask, updatedAt: T + 6000, statusChangedAt: T + 6000 }
  const ocLive2 = applyLiveEvidenceToTasks([ocTask2], [ocNoTs], T + 7000, AUTO_SETTINGS)
  assert.equal(ocLive2.tasks[0].status, 'paused', 'no-timestamp session whose updatedAt <= board touch must not reopen')
  // P3-1：无 lastUserAt 且助手活动把 updatedAt 推到人工改卡之后，也无法确认是新用户消息，map 有旧指纹时保守不重开。
  const ocNoTsNewer = { ...ocOld, lastUserAt: 0, updatedAt: T + 9000 }
  const ocTask3 = { ...ocTask, updatedAt: T + 5000, statusChangedAt: T + 5000 }
  const ocLive3 = applyLiveEvidenceToTasks([ocTask3], [ocNoTsNewer], T + 10000, AUTO_SETTINGS)
  assert.equal(ocLive3.tasks[0].status, 'paused', 'no-timestamp map-diff with newer assistant updatedAt is conservatively ignored')
  assert.equal(ocLive3.autoLog.filter((x) => x.ownerNew).length, 0)

  // P2-1：manual 任务带 pending(m1)，摘要只收到 m2 证据 → 清 pending 且把 m1 pending 指纹记入 map；切回 auto 后旧 m1 消息不再重开。
  const s1 = sess('r5-m1', T + 1000, { agent: 'dsh', key: 'dsh:r5-m1', userCount: 2, userTexts: ['m1旧', 'm1新要求'], lastUserAt: T + 500, lastUserText: 'm1新要求', lastAssistantAt: T + 1000, lastAssistantText: 'm1a', outcome: '' })
  const s2 = sess('r5-m2', T + 2000, { agent: 'dsh', key: 'dsh:r5-m2', userCount: 1, userTexts: ['m2旧'], lastUserAt: T - 90000, lastUserText: 'm2旧', lastAssistantAt: T + 2000, lastAssistantText: '助手m2活动', outcome: 'done' })
  const sig1 = sessionUserSignal(s1); const sig2 = sessionUserSignal(s2)
  const tMan = { id: 't-r5-manual-pending', advancePolicy: 'manual', insightId: 'wi:r5m', title: '手动多会话', status: 'review', nextStep: '人工验收', sessionId: s1.id, sessionIds: [s1.id, s2.id], sessionKeys: [s1.key, s2.key], pendingOwnerSig: sig1, pendingOwnerSessionKey: s1.key, pendingOwnerAt: T - 100, pendingOwnerNextStep: '旧建议', observedUserSig: 'm1-old', liveUserSig: 'm1-old', liveUserSigs: { [s1.key]: 'm1-old', [s2.key]: 'm2-old' }, updatedAt: T - 5000, statusChangedAt: T - 5000 }
  const itemOnlyM2 = { id: 'wi:r5m', title: '手动多会话', status: 'continue', samples: ['m2进展'], nextSteps: ['继续'], recentAt: T + 2000, agents: ['dsh'], roles: [], sessionKeys: [s1.key, s2.key], sessionIds: [s1.id, s2.id] }
  const evOnlyM2 = { [s2.key]: { updatedAt: T + 2000, lastUserAt: T - 90000, lastUserText: 'm2旧', lastAssistantAt: T + 2000, lastAssistantText: '助手m2活动', userSig: sig2, state: 'continue', doing: 'm2进展', nextStep: '继续' } }
  const sumMan = applyProgressToTasks([tMan], [itemOnlyM2], { touchedIds: ['wi:r5m'], now: T + 3000, taskBindings: { 'wi:r5m': 't-r5-manual-pending' }, evidence: evOnlyM2, settings: { tasks: { defaultAdvancePolicy: 'manual' } } }).tasks[0]
  assert.equal(sumMan.status, 'review'); assert.equal(sumMan.pendingOwnerSig, undefined)
  assert.equal(sumMan.liveUserSigs[s1.key], sig1, 'manual summary discard must consume pending fingerprint into map')
  assert.equal(sumMan.liveUserSigs[s2.key], sig2)
  // 人工切回 auto（此处任务已无 pending），带两会话证据 live 不再重开旧 m1 消息。
  const switched = applyLiveEvidenceToTasks([{ ...sumMan, advancePolicy: 'auto' }], [s1, s2], T + 4000, AUTO_SETTINGS)
  assert.equal(switched.tasks[0].status, 'review', 'old pending message must not reopen after switching back to auto')
  assert.equal(switched.autoLog.filter((x) => x.ownerNew).length, 0)
})

console.log(`\n${passed} progress checks passed`)
