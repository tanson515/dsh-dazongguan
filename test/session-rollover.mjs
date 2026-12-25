import assert from 'node:assert/strict'
import { OWNER_ROLLOVER_RATIO, OWNER_ROLLOVER_COOLDOWN_MS, ownerPressureRatio, shouldAutoRequestOwnerRollover, requestOwnerSessionRollover, buildOwnerRolloverBootstrap } from '../lib/session-rollover.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok - ' + name) }
  catch (e) { console.error('FAIL - ' + name + ' \n  ' + (e?.stack || e)); process.exitCode = 1 }
}
function mem(settings = {}) {
  const d = { settings: { channels: { sessionId: 's-owner' }, ...settings }, state: {}, audit: [] }
  return { d, loadSettings: () => structuredClone(d.settings), loadState: () => structuredClone(d.state), saveState(s) { d.state = structuredClone(s) }, appendAudit(e) { d.audit.push(e) } }
}

await ok('N17 rollover pressure helper: threshold, clamping, existing request/last-rotation cooldown suppress auto requests', () => {
  assert.equal(ownerPressureRatio({ pressureTokens: 75000, contextWindow: 100000 }), 0.75)
  assert.equal(ownerPressureRatio({ pressureTokens: -1, contextWindow: 100000 }), 0)
  assert.equal(ownerPressureRatio({ pressureTokens: 3, contextWindow: 0 }), 0)
  assert.equal(ownerPressureRatio(null), 0)
  const now = 1000000
  assert.equal(shouldAutoRequestOwnerRollover({}, { pressureTokens: Math.floor(100000 * (OWNER_ROLLOVER_RATIO - 0.001)), contextWindow: 100000 }, now), false)
  assert.equal(shouldAutoRequestOwnerRollover({}, { pressureTokens: Math.floor(100000 * OWNER_ROLLOVER_RATIO), contextWindow: 100000 }, now), true)
  assert.equal(shouldAutoRequestOwnerRollover({ ownerSessionRotation: { status: 'requested' } }, { pressureTokens: 99000, contextWindow: 100000 }, now), false)
  assert.equal(shouldAutoRequestOwnerRollover({ ownerSessionRotation: { status: 'failed' } }, { pressureTokens: 99000, contextWindow: 100000 }, now), false, 'failure waits for a boss/manual retry, not an auto loop')
  assert.equal(shouldAutoRequestOwnerRollover({ lastOwnerRotation: { at: now - 1000 } }, { pressureTokens: 99000, contextWindow: 100000 }, now), false)
  assert.equal(shouldAutoRequestOwnerRollover({ lastOwnerRotation: { at: now - OWNER_ROLLOVER_COOLDOWN_MS - 1 } }, { pressureTokens: 99000, contextWindow: 100000 }, now), true)
})

await ok('N17 rollover request is tied to the current owner session; manual force retries failure but cannot stack active requests', () => {
  const s = mem()
  assert.equal(requestOwnerSessionRollover(s, { now: 100, reason: 'context_pressure', ratio: 0.75, requestedBy: 'context_pressure' }).ok, true)
  assert.equal(s.d.state.ownerSessionRotation.status, 'requested'); assert.equal(s.d.state.ownerSessionRotation.fromSessionId, 's-owner'); assert.equal(s.d.state.ownerSessionRotation.ratio, 0.75)
  assert.equal(s.d.audit.filter((a) => a.type === 'owner_session_rollover_requested').length, 1)
  const again = requestOwnerSessionRollover(s, { now: 200, force: true })
  assert.equal(again.ok, false); assert.equal(again.already, true); assert.equal(s.d.audit.filter((a) => a.type === 'owner_session_rollover_requested').length, 1)
  s.d.state.ownerSessionRotation = { ...s.d.state.ownerSessionRotation, status: 'failed', error: 'simulated' }; s.d.settings.channels.sessionId = 's-owner-current'
  assert.equal(requestOwnerSessionRollover(s, { now: 300 }).ok, false)
  assert.equal(requestOwnerSessionRollover(s, { now: 400, force: true, reason: 'boss retry' }).ok, true)
  assert.equal(s.d.state.ownerSessionRotation.fromSessionId, 's-owner-current'); assert.equal(s.d.state.ownerSessionRotation.reason, 'boss retry')
  const empty = mem({ channels: {} })
  assert.equal(requestOwnerSessionRollover(empty, { now: 1 }).ok, false)
  assert.equal(empty.d.state.ownerSessionRotation, undefined)
})

await ok('N17 bootstrap keeps the same 大总管 identity and tells the fresh session to lazy-read durable board/habits/dossiers + old session only for history', () => {
  const text = buildOwnerRolloverBootstrap('session-old-123', 'context_pressure')
  assert.ok(text.includes('[大总管 · 新会话上岗]') && text.includes('你还是同一个大总管，老板没有换人，不是新任或继任'))
  assert.ok(text.includes('旧会话 id=session-old-123') && text.includes('系统已归档') && text.includes('不要把旧会话摘要或你记得的旧状态当成现在的任务事实'))
  assert.ok(text.includes('不用把旧聊天或全部资料读一遍') && text.includes('按需读'))
  assert.ok(text.includes('dazongguan_task action=list') && text.includes('dazongguan_habits') && text.includes('dazongguan_dossier action=get taskId=<id>'))
  assert.ok(text.includes('已完成/归档没有疑点不必全读') && text.includes('任务、档案、工具回执才是事实'))
  assert.ok(text.includes('还是我，大总管；新会话已就绪，后续照常') && text.includes('不用重新做自我介绍') && text.includes('dazongguan_session action=rotate'))
})

console.log(`\n${passed} session rollover checks passed`)
