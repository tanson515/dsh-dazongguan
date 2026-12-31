import './isolate-env.mjs'
// New-session notification flow: the first use creates one long-lived 大总管
// session; later patrol batches are delivered into that same session as one
// message that asks the boss how to handle the items.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createEngine } from '../lib/engine.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-session-'))
const store = createStore(dir)
// 隔离：不读取真实用户目录下的 opencode/Hermes 数据，避免本机真实失败会话挤占待确认测试批次。
const origUserProfile = process.env.USERPROFILE
const origHome = process.env.HOME
process.env.USERPROFILE = dir
process.env.HOME = dir
const calls = { create: 0, prompt: [], rename: [] }
const ctx = {
  get(name) {
    if (name !== 'sessionController') return undefined
    return {
      async create() { calls.create += 1; return { sessionId: 'session-dzg-' + calls.create } },
      async rename(r) { calls.rename.push(r); return r },
      async prompt(req) { calls.prompt.push(req); return { accepted: true } },
      async list() { return { items: [
        { sessionId: 's-a', updatedAt: Date.now(), blank: false },
        { sessionId: 's-b', updatedAt: Date.now() - 1000, blank: false },
      ] } },
      async state() { return { running: false, pendingInput: ['approval'] } },
    }
  },
}
const engine = createEngine({ ctx, store })
const s0 = store.loadSettings()
s0.llm.enabled = false
s0.onboardingDone = true
s0.sources.session = false
s0.channels.sessionId = ''
store.saveSettings(s0)

let passed = 0
async function ok(name, fn) { try { await fn(); passed += 1; console.log('ok -', name) } catch (e) { console.error('FAIL -', name, '\n ', e.message); process.exitCode = 1 } }

await ok('default builtin triggers merged: E2 patrol wake-up + E6 task/session scan', async () => {
  const t = store.loadTriggers()
  const e2 = t.find((x) => x.id === 'E2'), e6 = t.find((x) => x.id === 'E6')
  assert.equal(e2.action, 'A1')
  assert.equal(e2.params.patrol, true)
  assert.equal(e6.kind, 'task')
  assert.equal(e6.params.watch, 'all')
  assert.ok(e6.params.checks.pending && e6.params.checks.jobs && e6.params.checks.board)
  assert.equal(t.find((x) => x.id === 'E3'), undefined)
})

await ok('first use creates one owner session and stores its id', async () => {
  const sid = await engine.ensureOwnerSession()
  assert.equal(sid, 'session-dzg-1')
  assert.equal(store.loadSettings().channels.sessionId, 'session-dzg-1')
  assert.equal(calls.create, 1)
  assert.equal(calls.prompt.length, 1)
  assert.ok(String(calls.prompt[0].content[0].text).includes('大总管上线'))
  assert.ok(String(calls.prompt[0].content[0].text).includes('【说人话 · 必须遵守】'), 'welcome carries plain-language rules')
  assert.ok(String(calls.prompt[0].content[0].text).includes('写进界面的字也必须遵守'), 'welcome carries UI-field rules')
  assert.equal(calls.rename[0].title, '大总管')
})

await ok('ensureOwnerSession is idempotent', async () => {
  const sid = await engine.ensureOwnerSession()
  assert.equal(sid, 'session-dzg-1')
  assert.equal(calls.create, 1)
})

await ok('patrol batch is delivered as ONE message into that session asking how to handle', async () => {
  const trigger = { id: 'E6', name: '会话卡在等确认', kind: 'task', schedule: { type: 'interval', minutes: 5 }, params: { watch: 'pending' }, action: 'A1', level: 'L1', enabled: true }
  const before = calls.prompt.length
  const r = await engine.runTrigger(trigger, { manual: true })
  assert.match(r.summary, /任务巡检：发现/)
  const newPrompts = calls.prompt.slice(before)
  assert.equal(newPrompts.length, 1, 'one batched message per run')
  assert.equal(newPrompts[0].sessionId, 'session-dzg-1')
  const text = newPrompts[0].content[0].text
  assert.ok(text.includes('请用「大总管」的口吻、大白话向老板汇报'), 'instructs the session agent to report plainly')
  assert.ok(text.includes('[大总管 · 巡检]'), 'marked as a scheduler-format patrol message')
  assert.ok(!text.includes('【说人话 · 必须遵守】') && !text.includes('发送前自检'), 'owner-ready message does not duplicate the plain-language guide already injected by pre-step')
  assert.ok(!text.includes('汇报规范 · 必须遵守（清单卡片版式 + 白话内容）'), 'owner-ready message does not duplicate the fixed report template (persistent pre-step guide carries it)')
  assert.ok(!text.includes('```dzg-card') && !text.includes('卡片/清单版式与白话不冲突'), 'card/list report template stays only in the persistent guide')
  assert.ok(text.includes('按常驻【汇报规范】'), 'message points to the persistent report guide')
  assert.ok(text.includes('⏳ 等待你决策'), 'includes task-board buckets snapshot')
  assert.ok(text.includes('会话在等你'), 'lists the pending-session item')
  const evs = store.loadEvents().filter((e) => e.triggerId === 'E6')
  assert.ok(evs.length >= 2, 'two pending sessions in this batch')
  assert.ok(evs.every((e) => e.delivered === true), 'events marked delivered')
})

await ok('deliverToSession marks the injected prompt as schedule context (not the user voice)', async () => {
  const sent = []
  ctx.get = (name) => (name === 'agents' ? { get: (id) => (id === 'session-dzg-1' ? { followup: (m) => sent.push(m), session: {} } : undefined) } : undefined)
  await engine.deliverToSession('session-dzg-1', 'hello')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].source.kind, 'schedule')
  assert.equal(sent[0].role, 'user')
  assert.ok(String(sent[0].content[0].text).includes('hello'))
})

if (origUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origUserProfile
if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome
fs.rmSync(dir, { recursive: true, force: true })
console.log(`\n${passed} session-flow checks passed`)
