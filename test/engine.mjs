// Engine-level integration test with a fake host ctx: gate, levels, confirm,
// actions A0–A4, quiet hours, daily limit. No real DSH services required.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore, localDateString } from '../lib/store.js'
import { createEngine, batchNewResults } from '../lib/engine.js'
import { createLlm } from '../lib/llm.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-engine-'))
const store = createStore(dir)
const calls = { prompt: [], create: [], fetch: [] }
let created = 0
let failNextPrompt = false
let promptGate = null
let fakeLlm = null
const sessionRows = []
const pendingMap = {}
const ctx = {
  get(name) {
    if (name === 'llm' && fakeLlm) return fakeLlm
    if (name === 'sessionController') return {
      async prompt(req) { if (failNextPrompt) { failNextPrompt = false; throw new Error('simulated prompt failure') } if (promptGate) await promptGate; calls.prompt.push(req); return { accepted: true } },
      async create() { created += 1; return { sessionId: 'session-test-' + created } },
      async list() { return { items: sessionRows } },
      async state(req) { return { running: false, pendingInput: pendingMap[req?.sessionId] || [] } },
    }
    if (name === 'credentials') return { async resolve() { return { value: 'test-pass' } }, async describe() { return { configured: true } }, async set() {} }
    return undefined
  },
}
const engine = createEngine({ ctx, store })
const settings = store.loadSettings()
settings.llm.enabled = false
settings.channels.sessionId = 'session-bound'
settings.channels.notifyWebhook = 'http://example.invalid/hook'
settings.channels.windowsToast = false
store.saveSettings(settings)

const origFetch = globalThis.fetch
globalThis.fetch = async (url, opts) => { calls.fetch.push({ url: String(url), opts }); return new Response('ok', { status: 200 }) }

let passed = 0
async function ok(name, fn) { try { await fn(); passed += 1; console.log('ok -', name) } catch (e) { console.error('FAIL -', name, '\n ', e.message); process.exitCode = 1 } }

const trigger = { id: 'T1', name: 'test', kind: 'rss', action: 'A0', level: 'L1', params: {} }
const cand = (id, title) => ({ id, kind: 'feed', title, summary: 's', url: 'https://x/' + id, source: 'test', createdAt: Date.now(), score: 1 })

await ok('A0 auto adds to inbox', async () => {
  const added = await engine.ingest([cand('c1', '第一条')], trigger, store.loadSettings(), { manual: true })
  assert.equal(added.length, 1)
  assert.equal(added[0].status, 'new')
})

await ok('dedupe skips same candidate', async () => {
  const added = await engine.ingest([cand('c1', '第一条')], trigger, store.loadSettings(), { manual: true })
  assert.equal(added.length, 0)
})

await ok('L3 confirm creates awaiting_confirm; confirm executes A1', async () => {
  const t = { ...trigger, id: 'T2', action: 'A1', level: 'L3' }
  const added = await engine.ingest([cand('c2', '需要确认的')], t, store.loadSettings(), { manual: true })
  assert.equal(added[0].status, 'awaiting_confirm')
  assert.equal(calls.prompt.length, 0)
  const r = await engine.confirmEvent(added[0].id)
  assert.equal(r.ok, true)
  assert.equal(calls.prompt.length, 1)
  assert.equal(calls.prompt[0].sessionId, 'session-bound')
  const ev = store.loadEvent(added[0].id)
  assert.equal(ev.status, 'new')
  assert.equal(ev.delivered, true)
})

await ok('A2 creates a new session and prompts it', async () => {
  const t = { ...trigger, id: 'T3', action: 'A2', level: 'L1' }
  const added = await engine.ingest([cand('c3', '交给新会话')], t, store.loadSettings(), { manual: true })
  assert.equal(added[0].status, 'new')
  assert.equal(created >= 1, true)
  assert.ok(calls.prompt.some((p) => p.sessionId.startsWith('session-test-')))
  const st = store.loadState()
  assert.ok(Object.keys(st.trackedSessions).length >= 1)
})

await ok('A3 posts to webhook', async () => {
  const t = { ...trigger, id: 'T4', action: 'A3', level: 'L1' }
  await engine.ingest([cand('c4', '通知我')], t, store.loadSettings(), { manual: true })
  assert.ok(calls.fetch.some((f) => f.url === 'http://example.invalid/hook'))
})

await ok('deny level stores denied and does not execute', async () => {
  const s = store.loadSettings(); s.levels.L1 = 'deny'; store.saveSettings(s)
  const t = { ...trigger, id: 'T5', action: 'A1', level: 'L1' }
  const before = calls.prompt.length
  const added = await engine.ingest([cand('c5', '被拒绝的')], t, store.loadSettings(), { manual: true })
  assert.equal(added[0].status, 'denied')
  assert.equal(calls.prompt.length, before)
  const s2 = store.loadSettings(); s2.levels.L1 = 'auto'; store.saveSettings(s2)
})

await ok('quiet hours block auto ingest', async () => {
  const s = store.loadSettings(); s.quiet = { enabled: true, start: '00:00', end: '23:59' }; store.saveSettings(s)
  const added = await engine.ingest([cand('c6', '静默期间')], trigger, store.loadSettings(), { manual: false })
  assert.equal(added.length, 0)
  const s2 = store.loadSettings(); s2.quiet.enabled = false; store.saveSettings(s2)
})

await ok('daily limit blocks after N events', async () => {
  const s = store.loadSettings(); s.dailyLimit = 1; store.saveSettings(s)
  const st = store.loadState(); st.sentDate = new Date().toLocaleDateString('en-CA'); st.sentCount = 1; store.saveState(st)
  const added = await engine.ingest([cand('c7', '超限')], trigger, store.loadSettings(), { manual: true })
  assert.equal(added.length, 0)
  const s2 = store.loadSettings(); s2.dailyLimit = 0; store.saveSettings(s2)
})


await ok('daily limit is enforced within one batch (not only on the next run)', async () => {
  const s = store.loadSettings(); s.dailyLimit = 3; store.saveSettings(s)
  const st = store.loadState(); st.sentDate = localDateString(new Date()); st.sentCount = 0; store.saveState(st)
  const batch = Array.from({ length: 5 }, (_, i) => cand('q' + i, '配额测试 ' + i))
  const added = await engine.ingest(batch, trigger, store.loadSettings(), { manual: true })
  assert.equal(added.length, 3, 'only 3 accepted in this single batch')
  assert.equal(store.loadState().sentCount, 3)
  const s2 = store.loadSettings(); s2.dailyLimit = 0; store.saveSettings(s2)
})

await ok('failed task-event delivery is retried next run (events are not lost)', async () => {
  const st0 = store.loadState()
  st0.trackedSessions = { 's-retry-1': { sessionId: 's-retry-1', title: '重试测试会话', startedAt: Date.now(), status: 'running' } }
  store.saveState(st0)
  const t = { ...trigger, id: 'T-retry', title: 'retry test', kind: 'task', schedule: { type: 'interval', minutes: 5 }, params: { watch: 'jobs' }, action: 'A1', level: 'L1' }
  failNextPrompt = true
  const before = calls.prompt.length
  const r1 = await engine.runTrigger(t, { manual: true })
  assert.match(r1.summary, /发现 1 条/)
  assert.equal(calls.prompt.length, before)
  let evs = store.loadEvents().filter((e) => e.triggerId === 'T-retry')
  assert.equal(evs.length, 1)
  assert.equal(evs[0].status, 'new')
  assert.notEqual(evs[0].delivered, true)
  const r2 = await engine.runTrigger(t, { manual: true })
  assert.match(r2.summary, /发现 0 条/)
  assert.equal(calls.prompt.length, before + 1)
  evs = store.loadEvents().filter((e) => e.triggerId === 'T-retry')
  assert.ok(evs.every((e) => e.delivered === true))
  assert.ok(calls.prompt[before].content[0].text.includes('任务会话结束'))
  const st1 = store.loadState(); delete st1.trackedSessions['s-retry-1']; store.saveState(st1)
})

await ok('task-board reminder marks only after successful delivery and retries', async () => {
  const day = localDateString(new Date())
  store.upsertTask({ id: 'task-e9-test', title: 'E9 到期测试任务', status: 'doing', due: day, source: 'user' })
  const t = { ...trigger, id: 'T-E9', title: 'E9 test', kind: 'task', schedule: { type: 'interval', minutes: 5 }, params: { watch: 'board' }, action: 'A1', level: 'L1' }
  failNextPrompt = true
  const before = calls.prompt.length
  const r1 = await engine.runTrigger(t, { manual: true })
  assert.match(r1.summary, /未送达/)
  assert.equal(calls.prompt.length, before)
  let tk = store.loadTasks().find((x) => x.id === 'task-e9-test')
  assert.equal(tk.dueRemindedDate, undefined)
  const r2 = await engine.runTrigger(t, { manual: true })
  assert.match(r2.summary, /提醒 1 条/)
  assert.equal(calls.prompt.length, before + 1)
  tk = store.loadTasks().find((x) => x.id === 'task-e9-test')
  assert.equal(tk.dueRemindedDate, day)
  const r3 = await engine.runTrigger(t, { manual: true })
  assert.match(r3.summary, /无到期/)
  store.removeTask('task-e9-test')
})

await ok('dossierPending skips paused/done tasks and stops asking once fields exist', async () => {
  store.upsertTask({ id: 'task-paused-t', title: '暂停测试任务', status: 'paused', source: 'user' })
  store.upsertTask({ id: 'task-done-t', title: '完成测试任务', status: 'done', source: 'user' })
  store.upsertTask({ id: 'task-active-t', title: '在跑测试任务', status: 'doing', source: 'user' })
  let ids = engine.dossierPending({ items: [] }).map((x) => x.task.id)
  assert.ok(ids.includes('task-active-t'))
  assert.ok(!ids.includes('task-paused-t'))
  assert.ok(!ids.includes('task-done-t'))
  store.upsertTask({ id: 'task-active-t', startedAt: '2026-12-24', nextAt: '2026-12-25', nextNode: '检查' })
  ids = engine.dossierPending({ items: [] }).map((x) => x.task.id)
  assert.ok(!ids.includes('task-active-t'))
  for (const id of ['task-paused-t', 'task-done-t', 'task-active-t']) store.removeTask(id)
})

await ok('manual run is blocked while another run is in progress (tick/runManual mutex)', async () => {
  let release = null
  promptGate = new Promise((r) => { release = r })
  const p1 = engine.runManual('E2')
  await new Promise((r) => setTimeout(r, 5))
  const p2 = await engine.runManual('E2')
  assert.equal(p2.busy, true)
  assert.match(p2.summary, /正在进行中/)
  release()
  const r1 = await p1
  assert.match(r1.summary, /已唤醒大总管/)
  promptGate = null
})

await ok('LLM call times out via signal and handles aborted finish chunk', async () => {
  let seenSignal = false
  const fakeCtx = { get(name) {
    if (name !== 'llm') return undefined
    return { stream(opts) {
      seenSignal = !!opts.signal && typeof opts.signal.aborted === 'boolean'
      return (async function* () {
        yield { type: 'text-delta', text: 'partial' }
        await new Promise((resolve) => { if (opts.signal.aborted) resolve(); else opts.signal.addEventListener('abort', () => resolve(), { once: true }) })
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'timed out' } } }
      })()
    } }
  } }
  const prev = store.loadSettings()
  const cfg = { ...prev, llm: { ...prev.llm, enabled: true, provider: 'test-provider', model: 'test-model', dailyBudget: 0 } }
  store.saveSettings(cfg)
  const keepAlive = setTimeout(() => {}, 2000) // AbortSignal.timeout uses an unref'ed timer; test needs one ref'ed handle
  try {
    const llm = createLlm(fakeCtx, store)
    const t0 = Date.now()
    await assert.rejects(() => llm.complete('hello', { maxTokens: 10, timeoutMs: 30 }), /timed out|aborted/i)
    assert.equal(seenSignal, true, 'signal passed to llm.stream')
    assert.ok(Date.now() - t0 < 2000, 'completed quickly on timeout')
  } finally { clearTimeout(keepAlive); store.saveSettings(prev) }
})

await ok('due watch creates one lightweight check task; record auto-archives no-news check; no duplicate same cycle', async () => {
  const w = engine.proactive.saveWatch({ topic: '内存 / SSD 价格', sources: '京东 / 淘宝 / 闲鱼', condition: '低于 600 元才说', frequency: 'daily', at: '09:00', origin: 'panel' })
  const ws = store.loadWatches(); const sw = ws.items.find((x) => x.id === w.id)
  sw.createdAt = new Date(2026, 11, 24, 8, 0, 0).getTime(); sw.updatedAt = sw.createdAt; store.saveWatches(ws)
  const e2 = store.loadTriggers().find((t) => t.id === 'E2')
  const dueNow = new Date(2026, 11, 24, 9, 30, 0).getTime()
  const before = calls.prompt.length
  const r = await engine.runTrigger(e2, { manual: true, now: dueNow })
  assert.match(r.summary, /已唤醒大总管/)
  const check = store.loadTasks().filter((t) => t.watchId === w.id && t.source === 'watch-check')
  assert.equal(check.length, 1)
  assert.equal(check[0].status, 'doing')
  assert.equal(calls.prompt.length, before + 1)
  const ptxt = calls.prompt[before].content[0].text
  assert.ok(ptxt.includes('【关注 · 到点查看（1 条）】'))
  assert.ok(ptxt.includes('dazongguan_watch action=record'))
  assert.ok(ptxt.includes('去哪里看：京东 / 淘宝 / 闲鱼'))
  const rr = engine.proactive.recordWatch({ id: w.id, taskId: check[0].id, summary: '今天没新变化', worthTelling: false, worthDoing: false })
  assert.equal(rr.archived, true)
  const done = store.loadTasks().find((t) => t.id === check[0].id)
  assert.equal(done.status, 'done')
  assert.equal(done.archived, true)
  assert.equal(done.resultSummary, '今天没新变化')
  assert.ok(store.loadWatches().items.find((x) => x.id === w.id).lastCheckedAt > 0)
  await engine.runTrigger(e2, { manual: true, now: dueNow + 60000 })
  assert.equal(store.loadTasks().filter((t) => t.watchId === w.id && t.source === 'watch-check').length, 1, 'not queued again in same daily cycle')
  engine.proactive.removeWatch(w.id)
  store.saveTasks(store.loadTasks().filter((t) => t.id !== check[0].id))
})

await ok('worth-doing: only evidence candidate kept; offer once/day; accept links task + dossier, no research before accept', async () => {
  const orig = store.loadSettings()
  const origDoss = store.loadDossiers()
  store.upsertTask({ id: 'task-disc-1', title: '内存价格调研', status: 'doing', source: 'agent', nextStep: '旧步骤' })
  store.saveDossiers({ ...origDoss, 'task-disc-1': { taskId: 'task-disc-1', title: '内存价格调研', origin: '老板要省钱', requirements: '调研', design: '对比', changes: '初始', criteria: [], sources: ['README.md'], updatedAt: 1 } })
  fakeLlm = {
    async *stream() {
      const one = JSON.stringify({ title: '给内存价格任务补一份多平台比价', why: '老板多次查内存与 SSD 价格', evidence: '关注项：京东/淘宝比价；任务 task-disc-1', nextStep: '整理三家平台当前价格并标注最低价', agent: 'dsh', relatedTaskIds: ['task-disc-1'], type: 'reference', confidence: 'high' })
      const two = JSON.stringify({ title: '没有证据的瞎建议', why: '空', evidence: '', nextStep: '', agent: '', relatedTaskIds: [], type: 'risk', confidence: 'low' })
      yield { type: 'text-delta', text: one + '\n' + two }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  try {
    const s = store.loadSettings(); s.llm = { ...s.llm, enabled: true, provider: 'fake-p', model: 'fake-m' }; s.discovery = { enabled: true, hours: 24 }; store.saveSettings(s)
    const sst = store.loadSuggestions(); sst.items = []; sst.lastRunAt = 0; sst.lastOfferedDate = ''; store.saveSuggestions(sst)
    const run = await engine.proactive.maybeRunDiscovery(Date.now(), { force: true })
    assert.equal(run.ok, true)
    assert.equal(run.candidates, 1, 'candidate without evidence dropped')
    let sg = store.loadSuggestions()
    assert.equal(sg.items.length, 1)
    assert.equal(sg.items[0].status, 'pending')
    assert.equal(sg.items[0].title, '给内存价格任务补一份多平台比价')
    assert.deepEqual(sg.items[0].relatedTaskIds, ['task-disc-1'])
    const offer1 = engine.proactive.takeSuggestionToOffer(Date.now())
    assert.ok(offer1 && offer1.id === sg.items[0].id)
    assert.equal(engine.proactive.takeSuggestionToOffer(Date.now()), null, 'only one offer per day')
    const ptext = engine.proactive.suggestionPrompt(offer1)
    assert.ok(ptext.includes('只提一嘴'))
    assert.ok(ptext.includes('不要先去调研'))
    const tkBefore = store.loadTasks().find((t) => t.id === 'task-disc-1')
    assert.equal(tkBefore.status, 'doing')
    assert.ok(!tkBefore.notes || !tkBefore.notes.includes('主动建议已采纳'), 'no changes before boss agrees')
    const rr = engine.proactive.respondSuggestion({ id: offer1.id, decision: 'accept' })
    assert.equal(rr.ok, true); assert.equal(rr.linked, true); assert.equal(rr.taskId, 'task-disc-1')
    const updated = store.loadTasks().find((t) => t.id === 'task-disc-1')
    assert.ok(updated.notes.includes('主动建议已采纳'))
    assert.equal(updated.status, 'doing')
    assert.ok(String(store.loadDossiers()['task-disc-1'].changes).includes('外部参考'))
    sg = store.loadSuggestions()
    assert.equal(sg.items.find((x) => x.id === offer1.id).status, 'accepted')
    assert.equal(sg.items.find((x) => x.id === offer1.id).acceptedTaskId, 'task-disc-1')
  } finally {
    fakeLlm = null
    store.saveSettings(orig)
    store.saveDossiers(origDoss)
    store.saveTasks(store.loadTasks().filter((t) => t.id !== 'task-disc-1'))
    const s2 = store.loadSuggestions(); s2.items = []; s2.lastRunAt = 0; s2.lastOfferedDate = ''; store.saveSuggestions(s2)
  }
})

await ok('watch recording: two consecutive failures ask boss once; success resets failure count', async () => {
  const w = engine.proactive.saveWatch({ topic: '失败测试关注', sources: '某个会挡登录的站', origin: 'panel' })
  let r = engine.proactive.recordWatch({ id: w.id, summary: '被登录挡住 403', failed: true })
  assert.equal(r.failed, true); assert.equal(r.failCount, 1); assert.equal(r.tellBoss, false)
  r = engine.proactive.recordWatch({ id: w.id, summary: '还是被登录挡住', failed: true })
  assert.equal(r.failCount, 2); assert.equal(r.tellBoss, true, 'second failure tells boss')
  r = engine.proactive.recordWatch({ id: w.id, summary: '第三次失败', failed: true })
  assert.equal(r.failCount, 3); assert.equal(r.tellBoss, false, 'only once until success resets')
  r = engine.proactive.recordWatch({ id: w.id, summary: '恢复能看了，无新变化', worthTelling: false })
  assert.equal(r.failed, false)
  const saved = store.loadWatches().items.find((x) => x.id === w.id)
  assert.equal(saved.failCount, 0); assert.equal(saved.lastError, '')
  engine.proactive.removeWatch(w.id)
})

await ok('three consecutive rejections pause worth-doing for 7 days; resume clears pause', async () => {
  const s = store.loadSuggestions()
  const now = Date.now()
  s.items = ['r1', 'r2', 'r3'].map((x) => ({ id: 'sg:' + x, title: '回退测试建议 ' + x, why: '测试', evidence: '测试', status: 'pending', createdAt: now }))
  s.lastRunAt = now; s.lastOfferedDate = ''; s.pausedUntil = 0; s.rejectStreak = 0
  store.saveSuggestions(s)
  let r = engine.proactive.respondSuggestion({ id: 'sg:r1', decision: 'reject' })
  assert.ok(!r.text.includes('主动建议先暂停 7 天'))
  r = engine.proactive.respondSuggestion({ id: 'sg:r2', decision: 'reject' })
  assert.ok(!r.text.includes('主动建议先暂停 7 天'))
  r = engine.proactive.respondSuggestion({ id: 'sg:r3', decision: 'reject' })
  assert.ok(r.text.includes('主动建议先暂停 7 天'))
  let s2 = store.loadSuggestions()
  assert.ok(s2.pausedUntil > now + 6 * 86400000)
  assert.equal(s2.rejectStreak, 0)
  assert.equal(engine.proactive.takeSuggestionToOffer(now), null, 'no offer while paused')
  engine.proactive.resumeSuggestions()
  s2 = store.loadSuggestions()
  assert.equal(s2.pausedUntil, 0)
  s2.items = []; s2.lastRunAt = 0; s2.lastOfferedDate = ''; store.saveSuggestions(s2)
})

await ok('E2 heartbeat attaches today’s one suggestion in report’s “by the way” section (no extra research)', async () => {
  const s = store.loadSuggestions()
  s.items = [{ id: 'sg:e2', title: '试一次 E2 附带建议', why: '任务卡住可优化', evidence: 'task-probe', nextStep: '给原任务补下一步', relatedTaskIds: [], type: 'followup', confidence: 'medium', status: 'pending', createdAt: Date.now(), offeredAt: 0 }]
  s.lastOfferedDate = ''; s.pausedUntil = 0; s.rejectStreak = 0
  store.saveSuggestions(s)
  const before = calls.prompt.length
  const e2 = store.loadTriggers().find((t) => t.id === 'E2')
  const r = await engine.runTrigger(e2, { manual: true, now: Date.now() + 60000 })
  assert.match(r.summary, /已唤醒大总管/)
  assert.equal(calls.prompt.length, before + 1)
  const txt = calls.prompt[before].content[0].text
  assert.ok(txt.includes('【主动建议 · 顺带一提（今天唯一 1 条）】'))
  assert.ok(txt.includes('sg:e2'))
  assert.ok(txt.includes('只提一嘴') && txt.includes('不要先去调研'))
  const s2 = store.loadSuggestions()
  assert.equal(s2.items[0].status, 'offered')
  assert.ok(s2.items[0].offeredAt > 0)
  s2.items = []; s2.lastOfferedDate = ''; store.saveSuggestions(s2)
})

await ok('audit log has entries', async () => {
  const audit = store.loadAudit(50)
  assert.ok(audit.length > 0)
  assert.ok(audit.some((a) => a.type === 'event_added'))
})

await ok('batchNewResults caps each message at 5 and keeps overflow pending for next round', async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ key: 'k' + i, task: '任务' + i, result: '结果' + i }))
  const b = batchNewResults(many, 5)
  assert.equal(b.batch.length, 5)
  assert.equal(b.remaining, 7)
  assert.deepEqual(b.batch.map((x) => x.key), ['k0', 'k1', 'k2', 'k3', 'k4'])
  const small = batchNewResults(many.slice(0, 3), 5)
  assert.equal(small.batch.length, 3)
  assert.equal(small.remaining, 0)
  assert.deepEqual(batchNewResults(null).batch, [])
})

globalThis.fetch = origFetch
fs.rmSync(dir, { recursive: true, force: true })
console.log(`\n${passed} engine checks passed`)
