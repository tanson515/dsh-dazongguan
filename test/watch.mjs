// v3: 定时唤醒（patrol）唤醒大总管会话；watch / social 等来源触发器已删（交给 agent）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createEngine } from '../lib/engine.js'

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

fs.rmSync(dir, { recursive: true, force: true })
console.log(`\n${passed} watch checks passed`)
