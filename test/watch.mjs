// End-to-end test for custom watch triggers and social-platform triggers
// against the real network sources (HN + B站 + 微博).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createEngine } from '../lib/engine.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-watch-'))
const store = createStore(dir)
const ctx = { get() { return undefined } }
const engine = createEngine({ ctx, store })
const settings = store.loadSettings()
settings.llm.enabled = false
settings.sources.hackerNews = true
settings.sources.session = true
settings.sources.social.bilibili = true
store.saveSettings(settings)

let passed = 0
async function ok(name, fn) { try { await fn(); passed += 1; console.log('ok -', name) } catch (e) { console.error('FAIL -', name, '\n ', e.message); process.exitCode = 1 } }

await ok('watch trigger with keywords filters and ingests', async () => {
  const t = { id: 'T-watch-ai', name: 'watch AI', kind: 'watch', params: { keywords: ['AI'] }, action: 'A0', level: 'L1', enabled: true, builtin: false }
  const r = await engine.runTrigger(t, { manual: true })
  assert.match(r.summary, /自定义 watch/)
  const evs = store.loadEvents().filter((e) => e.triggerId === 'T-watch-ai')
  for (const e of evs) assert.ok(`${e.title} ${e.summary}`.toLowerCase().includes('ai'), `unexpected event: ${e.title}`)
  console.log('   watch events:', evs.length, evs.slice(0, 2).map((e) => e.title).join(' | '))
})

await ok('social trigger platform filter (bilibili)', async () => {
  const t = { id: 'T-social-bili', name: 'B站热门', kind: 'social', params: { platform: 'bilibili' }, schedule: { type: 'interval', minutes: 30 }, action: 'A0', level: 'L1', enabled: true, builtin: false }
  const r = await engine.runTrigger(t, { manual: true })
  const evs = store.loadEvents().filter((e) => e.triggerId === 'T-social-bili')
  assert.ok(evs.length > 0, 'bilibili events expected, summary: ' + r.summary)
  assert.ok(evs.every((e) => e.source === 'B站热门'))
  console.log('   bilibili events:', evs.length)
})

await ok('pending-session check does not throw without a session service', async () => {
  const t = { id: 'E6', name: '会话卡在等确认', kind: 'task', params: { watch: 'pending' }, action: 'A0', level: 'L1', enabled: true }
  const r = await engine.runTrigger(t, { manual: true })
  assert.match(r.summary, /任务巡检/)
})

fs.rmSync(dir, { recursive: true, force: true })
console.log(`\n${passed} watch checks passed`)
