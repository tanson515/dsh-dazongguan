import './isolate-env.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectNightlyReconcile, beginNightlyReconcile, failNightlyReconcile, timeoutNightlyReconcile, finishNightlyReconcile, markNightlyReview, clearNightlyReview, requestNightlyReconcile, buildNightlyReconcilePrompt, collectMissingTaskCandidates, pendingMissingReviews, decideMissingCandidate, writeRestoreReconcileMarker, peekRestoreReconcileMarker, markRestoreReconcileMarkerConsumed, restoreReconcileMarkerPath, matchesNightlyRun, NIGHTLY_DEADLINE_MS, NIGHTLY_RETRY_MAX, NIGHTLY_RETRY_DELAYS_MS } from '../lib/nightly-reconcile.js'
import { buildResumeReviewBlock } from '../lib/resume.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok - ' + name) }
  catch (e) { console.error('FAIL - ' + name + ' \n  ' + (e?.stack || e)); process.exitCode = 1 }
}
const at = (h, m = 0, d = 26) => new Date(2026, 11, d, h, m, 0, 0).getTime()

function mem(tasks = []) {
  const d = { state: {}, tasks: structuredClone(tasks), audit: [], ledger: { items: [] }, dossiers: {} }
  return {
    d,
    loadState: () => structuredClone(d.state), saveState(s) { d.state = structuredClone(s) },
    loadTasks: () => structuredClone(d.tasks),
    loadLedger: () => structuredClone(d.ledger), loadDossiers: () => structuredClone(d.dossiers),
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
  assert.equal(inspectNightlyReconcile({ nightlyReconcile: { ...requested.nightlyReconcile, requestedBy: 'backup_restore' } }, at(14, 5)).manual, false, 'restore-driven request is never labelled manual')
})

await ok('N16 nightly lifecycle marks review without touching updatedAt, clears it, finish audit/release, timeout/fail leave recoverable state', () => {
  const s = mem([{ id: 'nt1', title: '待盘点任务', status: 'doing', updatedAt: 123 }])
  const b = beginNightlyReconcile(s, at(3), '2026-12-26')
  assert.equal(b.status, 'running'); assert.equal(b.deadlineAt, at(3) + NIGHTLY_DEADLINE_MS)
  assert.match(b.runId, /^nr-/); assert.equal(matchesNightlyRun(s.loadState(), b.runId), true); assert.equal(matchesNightlyRun(s.loadState(), 'nr-old-dead-run'), false)
  assert.equal(inspectNightlyReconcile(s.loadState(), at(3, 5)).phase, 'active')
  assert.equal(markNightlyReview(s, 'nt1', '看板 doing，但原会话说已暂停', at(3, 1)).ok, true)
  assert.equal(s.loadTasks()[0].reviewNeeded, true); assert.equal(s.loadTasks()[0].updatedAt, 123, 'flagging must not fake task progress')
  assert.equal(markNightlyReview(s, 'missing', 'x').ok, false); assert.equal(markNightlyReview(s, 'nt1', '').ok, false)
  assert.equal(clearNightlyReview(s, 'nt1', '已回原会话核实仍在跑', at(3, 2)).ok, true)
  assert.equal(s.loadTasks()[0].reviewNeeded, false); assert.equal(s.loadTasks()[0].updatedAt, 123)
  assert.equal(finishNightlyReconcile(s, '共核对1条，纠正0，待核对0', at(3, 3)).ok, true)
  assert.equal(s.loadState().nightlyReconcile.status, 'done')
  assert.equal(matchesNightlyRun(s.loadState(), b.runId), false, 'finished run id cannot authorize late calls')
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
  const sExpired = mem([]); beginNightlyReconcile(sExpired, at(3), '2026-12-26')
  assert.equal(requestNightlyReconcile(sExpired, at(3, 15)).ok, true, 'manual trigger after 15min deadline first times out the stale run instead of being rejected')
  assert.equal(sExpired.loadState().nightlyReconcile.status, 'requested')
  assert.ok(sExpired.d.audit.some((a) => a.type === 'nightly_reconcile_timeout') && sExpired.d.audit.some((a) => a.type === 'nightly_reconcile_requested'))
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

await ok('N16 missing-board candidates come only from unlinked ledger/dossiers; ignore persists, need_boss stays visible, freshly updated evidence resurfaces', () => {
  const tasks = [
    { id: 'task-insight-a', insightId: 'wi:a', title: '已有任务', status: 'doing', updatedAt: 1 },
    { id: 'task-arch', title: '已归档任务', status: 'done', archived: true, updatedAt: 1 },
  ]
  const ledger = { items: [
    { id: 'wi:a', title: '已关联台账项', status: 'continue' },
    { id: 'wi:lost', title: '丢失的台账任务', status: 'continue', summary: '旧摘要说在推进', nextSteps: ['补齐实测'], agents: ['opencode'], recentAt: 1000 },
  ] }
  const dossiers = {
    'task-insight-a': { title: '已有任务', updatedAt: 1 },
    'task-insight-lost': { taskId: 'task-insight-lost', title: '丢失的台账任务', changes: '档案说本地还在做', updatedAt: 2000 },
    'task-insight-only': { title: '只有档案的漏项', nextNode: '问老板是否恢复', updatedAt: 3000 },
    'task-arch': { title: '已归档任务', updatedAt: 1 },
  }
  let cs = collectMissingTaskCandidates(tasks, ledger, dossiers, {})
  assert.deepEqual(cs.map((c) => c.candidateId).sort(), ['task-insight-lost', 'task-insight-only'])
  const lost = cs.find((c) => c.candidateId === 'task-insight-lost')
  assert.equal(lost.sources, 'ledger+dossier'); assert.equal(lost.stamp, 2000); assert.ok(lost.summary.includes('旧摘要'))
  const prompt = buildNightlyReconcilePrompt(tasks, at(3), { missingCandidates: cs })
  assert.ok(prompt.includes('疑似看板漏项') && prompt.includes('candidateId=task-insight-lost') && prompt.includes('candidateId=task-insight-only'))
  assert.ok(prompt.includes('只是台账/档案里的线索，不是事实') && prompt.includes('不得只凭旧台账/档案文字直接新建') && prompt.includes('missing_added') && prompt.includes('missing_ignore') && prompt.includes('missing_review'))
  const runPrompt = buildNightlyReconcilePrompt(tasks, at(3), { missingCandidates: [], runId: 'nr-test-run' })
  assert.ok(runPrompt.includes('runId=nr-test-run') && runPrompt.includes('action=finish runId="nr-test-run"') && runPrompt.includes('不带或带错会被拒绝'))
  const normal = buildNightlyReconcilePrompt(tasks, at(3))
  assert.ok(normal.includes('没有发现「有登记但看板无对应任务」'))

  const s = mem(tasks); s.d.ledger = structuredClone(ledger); s.d.dossiers = structuredClone(dossiers)
  assert.equal(decideMissingCandidate(s, 'task-insight-lost', 'need_boss', '').ok, false)
  assert.equal(decideMissingCandidate(s, 'task-insight-only', 'need_boss', '档案有，但看板无；要老板定是否恢复').ok, true)
  let pending = pendingMissingReviews(s.loadTasks(), s.loadLedger(), s.loadDossiers(), s.loadState().reconcileMissing)
  assert.equal(pending.length, 1); assert.ok(pending[0].reviewNote.includes('要老板定'))
  const rb = buildResumeReviewBlock(s.loadTasks(), at(3), pending)
  assert.equal(rb.missingReviewFlagged, 1); assert.equal(rb.hasWork, true)
  assert.ok(rb.text.includes('疑似看板漏项') && rb.text.includes('candidateId=task-insight-only') && rb.text.includes('要老板定') && rb.text.includes('线索不是事实'))
  assert.ok(buildNightlyReconcilePrompt(s.loadTasks(), at(3), { missingCandidates: collectMissingTaskCandidates(s.loadTasks(), s.loadLedger(), s.loadDossiers(), s.loadState().reconcileMissing) }).includes('上次待核对'))
  assert.equal(decideMissingCandidate(s, 'task-insight-only', 'ignore', '已被现有两条关注任务覆盖').ok, true)
  cs = collectMissingTaskCandidates(s.loadTasks(), s.loadLedger(), s.loadDossiers(), s.loadState().reconcileMissing)
  assert.ok(!cs.some((c) => c.candidateId === 'task-insight-only'), 'ignored unchanged candidate suppressed')
  pending = pendingMissingReviews(s.loadTasks(), s.loadLedger(), s.loadDossiers(), s.loadState().reconcileMissing)
  assert.ok(!pending.some((c) => c.candidateId === 'task-insight-only'))
  assert.equal(decideMissingCandidate(s, 'no-such', 'ignore', 'x').ok, false)
  s.d.dossiers['task-insight-only'].updatedAt = 4000
  cs = collectMissingTaskCandidates(s.loadTasks(), s.loadLedger(), s.loadDossiers(), s.loadState().reconcileMissing)
  assert.ok(cs.some((c) => c.candidateId === 'task-insight-only'), 'new dossier activity brings an ignored candidate back')
  assert.equal(decideMissingCandidate(s, 'task-insight-only', 'need_boss', '新资料仍不够，等老板定').ok, true)
  delete s.d.dossiers['task-insight-only']
  pending = pendingMissingReviews(s.loadTasks(), s.loadLedger(), s.loadDossiers(), s.loadState().reconcileMissing)
  assert.ok(pending.some((c) => c.candidateId === 'task-insight-only' && c.reviewNote.includes('来源资料已不在')), 'need_boss snapshot survives removal/rollback of its source dossier')
  assert.equal(decideMissingCandidate(s, 'task-insight-only', 'ignore', '老板确认不再恢复').ok, true, 'stored snapshot can still be resolved after its source disappears')
  pending = pendingMissingReviews(s.loadTasks(), s.loadLedger(), s.loadDossiers(), s.loadState().reconcileMissing)
  assert.ok(!pending.some((c) => c.candidateId === 'task-insight-only'))
  s.d.tasks.push({ id: 'task-recovered-random', status: 'doing', title: '已核实补回' })
  cs = collectMissingTaskCandidates(s.loadTasks(), s.loadLedger(), s.loadDossiers(), s.loadState().reconcileMissing)
  assert.ok(cs.some((c) => c.candidateId === 'task-insight-lost'), 'random task id does not yet suppress the old lead before missing_added is recorded')
  assert.equal(decideMissingCandidate(s, 'task-insight-lost', 'added', '已补建 task-recovered-random，依据是三条生效日程和今日实际交付', Date.now(), '').ok, false, 'missing_added requires the newly added task id')
  assert.equal(decideMissingCandidate(s, 'task-insight-lost', 'added', '已补建 task-recovered-random，依据是三条生效日程和今日实际交付', Date.now(), 'no-such-task').ok, false)
  assert.equal(decideMissingCandidate(s, 'task-insight-lost', 'added', '已补建 task-recovered-random，依据是三条生效日程和今日实际交付', Date.now(), 'task-recovered-random').ok, true, 'missing_added can still be recorded after the task exists to close the lead honestly')
  assert.equal(s.loadState().reconcileMissing['task-insight-lost'].decision, 'added')
  assert.equal(s.loadState().reconcileMissing['task-insight-lost'].addedTaskId, 'task-recovered-random')
  assert.equal(decideMissingCandidate(s, 'task-insight-lost', 'added', '', Date.now(), 'task-recovered-random').ok, false)
  pending = pendingMissingReviews(s.loadTasks(), s.loadLedger(), s.loadDossiers(), s.loadState().reconcileMissing)
  assert.ok(!pending.some((c) => c.candidateId === 'task-insight-lost') && !pending.some((c) => c.candidateId === 'task-insight-only'))
  cs = collectMissingTaskCandidates(s.loadTasks(), s.loadLedger(), s.loadDossiers(), s.loadState().reconcileMissing)
  assert.ok(!cs.some((c) => c.candidateId === 'task-insight-lost'), 'added lead is hidden while its linked recovered task exists even when its id differs')
  s.d.tasks = s.d.tasks.filter((t) => t.id !== 'task-recovered-random')
  cs = collectMissingTaskCandidates(s.loadTasks(), s.loadLedger(), s.loadDossiers(), s.loadState().reconcileMissing)
  assert.ok(cs.some((c) => c.candidateId === 'task-insight-lost'), 'an added lead resurfaces if its recovered task is later lost again; unlike ignore it is not permanently suppressed')
})

await ok('N16 restore marker is written atomically enough for worker→restart handoff, ignores consumed marker and a new restore re-arms it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dzg-n16-restore-'))
  try {
    assert.equal(peekRestoreReconcileMarker(root), null)
    const p = writeRestoreReconcileMarker(root, { jobId: 'job-1', snapshotId: 'snap-1', categories: ['dazongguan', 'hermes'], restoredFiles: 42 }, 123)
    assert.equal(p, restoreReconcileMarkerPath(root)); assert.ok(p.startsWith(root))
    let m = peekRestoreReconcileMarker(root)
    assert.equal(m.jobId, 'job-1'); assert.equal(m.restoredFiles, 42); assert.equal(m.createdAt, 123); assert.equal(m.consumedAt, undefined)
    markRestoreReconcileMarkerConsumed(root, 456, { consumedBy: 'nightly-reconcile' })
    m = peekRestoreReconcileMarker(root)
    assert.equal(m.consumedAt, 456); assert.equal(m.consumedBy, 'nightly-reconcile')
    writeRestoreReconcileMarker(root, { jobId: 'job-2', snapshotId: 'snap-2', categories: ['dsh'], restoredFiles: 7 }, 789)
    m = peekRestoreReconcileMarker(root)
    assert.equal(m.jobId, 'job-2'); assert.equal(m.consumedAt, undefined, 'later restore must request a fresh inventory')
    assert.deepEqual(fs.readdirSync(root).filter((x) => x.endsWith('.tmp')), [], 'atomic marker writes leave no temp files')
  } finally {
    if (root.startsWith(os.tmpdir()) && path.basename(root).startsWith('dzg-n16-restore-')) fs.rmSync(root, { recursive: true, force: true })
  }
})

await ok('N16 timeout/fail auto-retries with backoff before noon, inherits retry count into a fresh run id, and stops when exhausted', () => {
  const s = mem([])
  const b1 = beginNightlyReconcile(s, at(3), '2026-12-26')
  const to1 = timeoutNightlyReconcile(s, at(3, 15))
  assert.equal(to1.retryCount, 1)
  assert.equal(to1.nextRetryAt, at(3, 15) + NIGHTLY_RETRY_DELAYS_MS[0])
  assert.equal(inspectNightlyReconcile(s.loadState(), at(3, 29)).phase, 'none', 'before nextRetryAt no retry')
  const due = inspectNightlyReconcile(s.loadState(), to1.nextRetryAt)
  assert.equal(due.phase, 'due'); assert.equal(due.retry, true)
  const b2 = beginNightlyReconcile(s, to1.nextRetryAt, '2026-12-26')
  assert.notEqual(b2.runId, b1.runId); assert.equal(b2.retryCount, 1, 'retry count inherited across attempts')
  const to2 = timeoutNightlyReconcile(s, to1.nextRetryAt + NIGHTLY_DEADLINE_MS)
  assert.equal(to2.retryCount, 2)
  assert.equal(to2.nextRetryAt, to1.nextRetryAt + NIGHTLY_DEADLINE_MS + NIGHTLY_RETRY_DELAYS_MS[1])
  // 中午 12:00 后不再重试
  const sLate = mem([]); beginNightlyReconcile(sLate, at(3), '2026-12-26')
  const tl = timeoutNightlyReconcile(sLate, at(11, 50)); assert.equal(tl.nextRetryAt, at(12, 5))
  assert.equal(inspectNightlyReconcile(sLate.loadState(), at(12, 6)).phase, 'none', 'retries only before noon')
  // 用尽次数
  sLate.saveState({ nightlyReconcile: { date: '2026-12-26', status: 'timeout', retryCount: NIGHTLY_RETRY_MAX, nextRetryAt: at(3, 30) } })
  assert.equal(inspectNightlyReconcile(sLate.loadState(), at(4)).phase, 'none')
  // 失败同样是可重试状态
  const sFail = mem([]); beginNightlyReconcile(sFail, at(3), '2026-12-26')
  const f = failNightlyReconcile(sFail, at(3, 5), 'session unavailable')
  assert.equal(f.retryCount, 1); assert.equal(f.nextRetryAt, at(3, 5) + NIGHTLY_RETRY_DELAYS_MS[0])
  assert.equal(inspectNightlyReconcile(sFail.loadState(), f.nextRetryAt).phase, 'due')
  // 成功后清零重试时间
  const sOk = mem([]); beginNightlyReconcile(sOk, at(3), '2026-12-26')
  finishNightlyReconcile(sOk, 'done', at(3, 4))
  assert.equal(sOk.loadState().nightlyReconcile.nextRetryAt, 0)
  assert.equal(inspectNightlyReconcile(sOk.loadState(), at(3, 30)).phase, 'none')
  // 跨天旧的重试记录不占新一天
  const sNext = mem([]); beginNightlyReconcile(sNext, at(3, 30, 26), '2026-12-26') // placeholder date overwritten below
  sNext.saveState({ nightlyReconcile: { date: '2026-12-26', status: 'timeout', retryCount: 2, nextRetryAt: at(6, 0, 26) } })
  assert.equal(inspectNightlyReconcile(sNext.loadState(), at(3, 10, 27)).phase, 'due', 'next day starts fresh at 03:00')
})

console.log(`\n${passed} nightly reconcile checks passed`)
