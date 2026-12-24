// Engine-level integration test with a fake host ctx: gate, levels, confirm,
// actions A0–A4, quiet hours, daily limit. No real DSH services required.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createEngine, batchNewResults } from '../lib/engine.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-engine-'))
const store = createStore(dir)
const calls = { prompt: [], create: [], fetch: [] }
let created = 0
const ctx = {
  get(name) {
    if (name === 'sessionController') return {
      async prompt(req) { calls.prompt.push(req); return { accepted: true } },
      async create() { created += 1; return { sessionId: 'session-test-' + created } },
      async list() { return { items: [] } },
      async state() { return { running: false, pendingInput: [] } },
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
