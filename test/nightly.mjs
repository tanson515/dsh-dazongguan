import assert from 'node:assert/strict'
import { inspectNightlyReconcile, beginNightlyReconcile, failNightlyReconcile, timeoutNightlyReconcile, finishNightlyReconcile, markNightlyReview, clearNightlyReview, requestNightlyReconcile, buildNightlyReconcilePrompt, NIGHTLY_DEADLINE_MS } from '../lib/nightly-reconcile.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok - ' + name) }
  catch (e) { console.error('FAIL - ' + name + ' \n  ' + (e?.stack || e)); process.exitCode = 1 }
}
const at = (h, m = 0, d = 26) => new Date(2026, 11, d, h, m, 0, 0).getTime()

function mem(tasks = []) {
  const d = { state: {}, tasks: structuredClone(tasks), audit: [] }
  return {
    d,
    loadState: () => structuredClone(d.state), saveState(s) { d.state = structuredClone(s) },
    loadTasks: () => structuredClone(d.tasks),
    patchTask(id, patch, opts = {}) { const t = d.tasks.find((x) => x.id === id); if (!t) return null; Object.assign(t, structuredClone(patch)); if (opts.touch === true) t.updatedAt = Number(opts.at) || Date.now(); return structuredClone(t) },
    appendAudit(e) { d.audit.push({ ts: Date.now(), ...e }) },
  }
}

await ok('N16 nightly schedule is due only 03:00–03:59 once per local date; active freezes with 15-minute expiry', () => {
  assert.equal(inspectNightlyReconcile({}, at(2, 59)).phase, 'none')
  assert.equal(inspectNightlyReconcile({}, at(3, 0)).phase, 'due')
  assert.equal(inspectNightlyReconcile({}, at(3, 59)).phase, 'due')
  assert.equal(inspectNightlyReconcile({}, at(4, 0)).phase, 'none')
  const done = { nightlyReconcile: { date: '2026-12-26', status: 'done', startedAt: at(3), finishedAt: at(3, 12) } }
  assert.equal(inspectNightlyReconcile(done, at(3, 30)).phase, 'none', 'one run per day')
  const running = { nightlyReconcile: { date: '2026-12-26', status: 'running', startedAt: at(3), deadlineAt: at(3) + NIGHTLY_DEADLINE_MS } }
  assert.equal(inspectNightlyReconcile(running, at(3, 14)).phase, 'active')
  assert.equal(inspectNightlyReconcile(running, at(3, 15)).phase, 'expired')
  const early = { nightlyReconcile: { date: '2026-12-26', status: 'running', startedAt: at(2, 50), deadlineAt: at(2, 50) + NIGHTLY_DEADLINE_MS } }
  assert.equal(inspectNightlyReconcile(early, at(3, 0)).phase, 'active', 'in-progress freeze stays active even into due window')
  const yesterday = { nightlyReconcile: { date: '2026-12-25', status: 'timeout', startedAt: at(3, 0, 25), finishedAt: at(3, 15, 25) } }
  assert.equal(inspectNightlyReconcile(yesterday, at(3, 0, 26)).phase, 'due', 'new local day can run again after previous timeout')
  const requested = { nightlyReconcile: { date: '2026-12-26', status: 'requested', requestedAt: at(14) } }
  assert.equal(inspectNightlyReconcile(requested, at(14, 5)).phase, 'due', 'manual request runs immediately outside 03 window')
  assert.equal(inspectNightlyReconcile(requested, at(14, 5)).manual, true)
})

await ok('N16 nightly lifecycle marks review without touching updatedAt, clears it, finish audit/release, timeout/fail leave recoverable state', () => {
  const s = mem([{ id: 'nt1', title: '待盘点任务', status: 'doing', updatedAt: 123 }])
  const b = beginNightlyReconcile(s, at(3), '2026-12-26')
  assert.equal(b.status, 'running'); assert.equal(b.deadlineAt, at(3) + NIGHTLY_DEADLINE_MS)
  assert.equal(inspectNightlyReconcile(s.loadState(), at(3, 5)).phase, 'active')
  assert.equal(markNightlyReview(s, 'nt1', '看板 doing，但原会话说已暂停', at(3, 1)).ok, true)
  assert.equal(s.loadTasks()[0].reviewNeeded, true); assert.equal(s.loadTasks()[0].updatedAt, 123, 'flagging must not fake task progress')
  assert.equal(markNightlyReview(s, 'missing', 'x').ok, false); assert.equal(markNightlyReview(s, 'nt1', '').ok, false)
  assert.equal(clearNightlyReview(s, 'nt1', '已回原会话核实仍在跑', at(3, 2)).ok, true)
  assert.equal(s.loadTasks()[0].reviewNeeded, false); assert.equal(s.loadTasks()[0].updatedAt, 123)
  assert.equal(finishNightlyReconcile(s, '共核对1条，纠正0，待核对0', at(3, 3)).ok, true)
  assert.equal(s.loadState().nightlyReconcile.status, 'done')
  assert.equal(finishNightlyReconcile(s, '重复', at(3, 4)).ok, false)
  assert.equal(requestNightlyReconcile(s, at(19, 10)).ok, true, 'manual trigger allowed even after today completed')
  assert.equal(inspectNightlyReconcile(s.loadState(), at(19, 10)).phase, 'due')
  const mb = beginNightlyReconcile(s, at(19, 10, 26), '2026-12-26')
  assert.equal(mb.status, 'running'); assert.equal(mb.manual, true, 'manual run is recorded')
  assert.equal(requestNightlyReconcile(s, at(19, 11)).ok, false, 'cannot stack a manual trigger while running')
  finishNightlyReconcile(s, '手动立即盘点完成', at(19, 12))
  assert.ok(s.d.audit.some((a) => a.type === 'nightly_reconcile_started') && s.d.audit.some((a) => a.type === 'nightly_reconcile_finished') && s.d.audit.some((a) => a.type === 'nightly_reconcile_review'))

  const s2 = mem([{ id: 'nt2', title: '超时任务', status: 'paused', updatedAt: 7 }])
  beginNightlyReconcile(s2, at(3), '2026-12-26')
  assert.equal(s2.d.state.nightlyReconcile.status, 'running')
  const to = timeoutNightlyReconcile(s2, at(3, 15))
  assert.equal(to.status, 'timeout'); assert.equal(inspectNightlyReconcile(s2.loadState(), at(3, 16)).phase, 'none')
  assert.equal(timeoutNightlyReconcile(s2, at(3, 20)), null)
  const s3 = mem([]); beginNightlyReconcile(s3, at(3), '2026-12-26')
  assert.equal(failNightlyReconcile(s3, at(3, 1), 'session unavailable').status, 'failed')
  assert.equal(inspectNightlyReconcile(s3.loadState(), at(3, 2)).phase, 'none', 'failed delivery does not retry every 30s in same day')
})

await ok('N16 nightly prompt enumerates non-archived tasks/flags, requires real evidence and finish receipt; no task becomes opt-out by archived flag', () => {
  const txt = buildNightlyReconcilePrompt([
    { id: 'nt-a', title: '正常任务', status: 'doing', nextStep: '继续实现', updatedAt: 1 },
    { id: 'nt-b', title: '被怀疑任务', status: 'paused', resumeWhen: '等环境', reviewNeeded: true, reviewNote: '探针说暂停但会话出了结果', updatedAt: 2 },
    { id: 'nt-old', title: '归档任务', status: 'done', archived: true, updatedAt: 3 },
  ], at(3))
  assert.ok(txt.includes('[大总管 · 每晚任务状态盘点]') && txt.includes('不是普通心跳') && txt.includes('不要回「本轮无事」'))
  assert.ok(txt.includes('dazongguan_reconcile action=finish') && txt.includes('15分钟') && txt.includes('今晚备份'))
  assert.ok(txt.includes('id=nt-a') && txt.includes('id=nt-b') && txt.includes('待老板核对') && txt.includes('探针说暂停但会话出了结果'))
  assert.ok(!txt.includes('id=nt-old'), 'archived tasks excluded')
  assert.ok(txt.includes('旧台账摘要') && txt.includes('不能单独作为纠错证据') && txt.includes('你的对话记忆也不是证据'))
  assert.ok(txt.includes('mark_review') && txt.includes('clear_review') && txt.includes('不要改任务状态'))
  assert.ok(buildNightlyReconcilePrompt([], at(3)).includes('dazongguan_reconcile action=finish'))
})

console.log(`\n${passed} nightly reconcile checks passed`)
