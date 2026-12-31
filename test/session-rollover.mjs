import './isolate-env.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { OWNER_ROLLOVER_RATIO, OWNER_ROLLOVER_COOLDOWN_MS, OWNER_ROLLOVER_STATUS, OWNER_ACTIVATION_KIND, OWNER_ACTIVATION_PHASE, OWNER_LIFECYCLE_VERSION, OWNER_RETRY_KIND, ownerPressureRatio, ownerSessionBusy, shouldAutoRequestOwnerRollover, requestOwnerSessionRollover, rolloverRequestBlockReason, ownerRolloverStatusLabel, ownerActivationLabel, startOwnerActivation, markOwnerActivationPhase, abandonOwnerActivation, finalizeOwnerActivation, clearOwnerRolloverPatrol, recordOwnerRolloverOutcome, normalizeOwnerLifecycleState, getOwnerRotation, getOwnerActivation, getOwnerLastRotation, getOwnerRolloverPatrol, getOwnerBacklogFailure, getOwnerArchiveFailures, getOwnerRetryAt, markOwnerRetry, clearOwnerRetry, noteOwnerArchiveFailure, markOwnerArchiveSuccess, clearOwnerArchiveFailures, queueOwnerCleanup, removeOwnerCleanupEntries, noteOwnerBacklogFailure, clearOwnerBacklogFailure, ownerLifecycleIssueText } from '../lib/owner-lifecycle-state.js'
import { readOwnerDialogue, buildOralClueExtractionPrompt, parseOralClues, fallbackOralClues } from '../lib/owner-dialogue.js'
import { buildOwnerRolloverBootstrap, ownerWelcomeText, buildWorkspaceRepairNote } from '../lib/owner-bootstrap.js'
import { parseDshSessionLog } from '../lib/dsh-session-log.js'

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
  assert.equal(ownerSessionBusy(null), true)
  assert.equal(ownerSessionBusy({ running: false, pendingInput: [], queue: null }), false)
  assert.equal(ownerSessionBusy({ running: false, pendingInput: [], queue: [{ placement: 'context' }] }), false, 'context-only queue is not a user turn and must not block rollover')
  assert.equal(ownerSessionBusy({ running: false, pendingInput: [], queue: [{ placement: 'queued' }] }), true)
  assert.equal(ownerSessionBusy({ running: false, pendingInput: ['question'], queue: [] }), true)
  assert.equal(ownerSessionBusy({ running: true, pendingInput: [], queue: [] }), true)
  const now = 1000000
  assert.equal(shouldAutoRequestOwnerRollover({}, { pressureTokens: Math.floor(100000 * (OWNER_ROLLOVER_RATIO - 0.001)), contextWindow: 100000 }, now), false)
  assert.equal(shouldAutoRequestOwnerRollover({}, { pressureTokens: Math.floor(100000 * OWNER_ROLLOVER_RATIO), contextWindow: 100000 }, now), true)
  assert.equal(shouldAutoRequestOwnerRollover({ ownerSessionRotation: { status: 'requested' } }, { pressureTokens: 99000, contextWindow: 100000 }, now), false)
  assert.equal(shouldAutoRequestOwnerRollover({ ownerSessionRotation: { status: 'failed' } }, { pressureTokens: 99000, contextWindow: 100000 }, now), false, 'failure waits for a boss/manual retry, not an auto loop')
  assert.equal(shouldAutoRequestOwnerRollover({ ownerSessionRotation: { status: 'expired' } }, { pressureTokens: 99000, contextWindow: 100000 }, now), true, 'waiting too long is not a hard failure: once high pressure is seen again the auto request may retry')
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
  s.d.state.ownerSessionRotation = { ...s.d.state.ownerSessionRotation, status: 'expired', error: 'waited too long' }
  assert.equal(requestOwnerSessionRollover(s, { now: 500, reason: 'context_pressure', ratio: 0.8, requestedBy: 'context_pressure' }).ok, true, 'expired request can be re-requested automatically without force')
  assert.equal(s.d.state.ownerSessionRotation.status, 'requested'); assert.equal(s.d.state.ownerSessionRotation.requestedAt, 500)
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

await ok('N17 old-chat oral clues: reads only real owner user/assistant text, redacts secrets, builds extraction prompt from durable index, parses/fallbacks into bootstrap clues', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dzg-n17-dialogue-'))
  try {
    const dir = path.join(root, 'sessions', 'ws-talk', 'session-talk')
    fs.mkdirSync(dir, { recursive: true })
    const ev = (type, data) => JSON.stringify({ type, data })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), [
      ev('user/message', { source: { kind: 'schedule' }, content: [{ type: 'text', text: '【大总管 · 主动巡检】系统自动提示不应算老板口头' }] }),
      ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '以后帮我把会议材料按项目归档，别忘了每周五提醒我。' }] }),
      ev('assistant/message', { message: { content: [{ type: 'text', text: '好，我记下了。' }] } }),
      ev('user/message', { source: { kind: 'dazongguan-habits' }, content: [{ type: 'text', text: '【说人话 · 必须遵守】不是老板发言' }] }),
      ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '密码是 abcd1234 不要外传' }] }),
      ev('assistant/message', { message: { content: [{ type: 'text', text: '我不会把密码写进任务。' }] } }),
    ].join('\n'))
    const d = readOwnerDialogue('session-talk', { dshHome: root })
    assert.equal(d.totalUser, 2); assert.equal(d.messages.length, 4)
    assert.ok(d.messages.some((m) => m.role === 'user' && m.text.includes('会议材料')))
    assert.ok(!d.messages.some((m) => m.text.includes('主动巡检') || m.text.includes('不是老板发言')), 'plugin/system injected user messages excluded')
    assert.ok(d.messages.some((m) => m.role === 'user' && m.text.includes('[已隐藏]') && !m.text.includes('abcd1234')), 'secret-like text redacted before prompt')
    assert.equal(readOwnerDialogue('missing-session', { dshHome: root }).messages.length, 0)
    const prompt = buildOralClueExtractionPrompt({
      dialogue: d.messages,
      tasks: [{ title: '已有任务', status: 'doing', nextStep: '下一步' }, { title: '已归档历史任务', status: 'done', archived: true, updatedAt: 10 }],
      habits: [{ statement: '喜欢表格', status: 'active' }],
      watches: [{ topic: '内存价格', enabled: true }],
    })
    assert.ok(prompt.includes('会议材料') && prompt.includes('已有任务') && prompt.includes('[已归档/done] 已归档历史任务') && prompt.includes('喜欢表格') && prompt.includes('内存价格'))
    assert.ok(prompt.includes('不要把这些线索说成已批准/已分配/已完成的正式任务') && prompt.includes('只输出严格 JSON') && prompt.includes('绝不转述密码、token、密钥'))
    assert.deepEqual(parseOralClues('说明\n{"items":["每周五提醒会议材料归档","每周五提醒会议材料归档","已落盘任务重复"]}'), ['每周五提醒会议材料归档', '已落盘任务重复'])
    assert.deepEqual(parseOralClues('{"items":[]}'), []); assert.deepEqual(parseOralClues('不是 JSON'), [])
    assert.deepEqual(parseOralClues('{"items":["密码是 abcd1234"]}'), ['密码是 [已隐藏]'])
    assert.deepEqual(parseOralClues('{"items":["password is hunter22"]}'), ['password is [已隐藏]'])
    const fb = fallbackOralClues(d.messages, { maxItems: 5 })
    assert.equal(fb.length, 2); assert.ok(fb.every((x) => x.includes('会议材料') || x.includes('[已隐藏]')))
    const boot = buildOwnerRolloverBootstrap('old', 'manual', ['每周五提醒会议材料归档'])
    assert.ok(boot.includes('旧会话口头线索') && boot.includes('只是提醒，不是事实') && boot.includes('每周五提醒会议材料归档') && boot.includes('不要凭线索擅自重启服务'))
  } finally {
    if (root.startsWith(os.tmpdir()) && path.basename(root).startsWith('dzg-n17-dialogue-')) fs.rmSync(root, { recursive: true, force: true })
  }
})

await ok('N17 explicit state machine + activation ledger: request terminal outcomes, phases, unified finalize/abandon, Chinese labels and shared DSH parser', () => {
  const s = mem()
  const r = requestOwnerSessionRollover(s, { now: 100, reason: 'manual' })
  assert.equal(r.ok, true); assert.equal(s.d.state.ownerSessionRotation.phase, undefined, 'phase/candidate belong to activation, not request')
  assert.ok(ownerRolloverStatusLabel(OWNER_ROLLOVER_STATUS.REQUESTED).includes('已安排'))
  assert.ok(ownerRolloverStatusLabel('weird').includes('状态异常'))
  assert.equal(ownerRolloverStatusLabel(''), '状态未知')
  assert.ok(rolloverRequestBlockReason({ status: OWNER_ROLLOVER_STATUS.REQUESTED }).length > 0)
  assert.ok(rolloverRequestBlockReason({ status: OWNER_ROLLOVER_STATUS.FAILED }).length > 0)
  assert.equal(rolloverRequestBlockReason({ status: OWNER_ROLLOVER_STATUS.FAILED }, { force: true }), '')
  assert.equal(rolloverRequestBlockReason({ status: OWNER_ROLLOVER_STATUS.EXPIRED }), '')
  assert.ok(rolloverRequestBlockReason({ status: 'unknown' }).length > 0)
  const act = startOwnerActivation(s, { kind: OWNER_ACTIVATION_KIND.ROLLOVER, fromSessionId: 'owner-old', candidateSessionId: 'cand-1', requestedAt: 100, reason: 'manual', now: 110 })
  assert.equal(act.phase, OWNER_ACTIVATION_PHASE.CANDIDATE_CREATED); assert.equal(act.candidateSessionId, 'cand-1')
  assert.equal(startOwnerActivation(s, { kind: OWNER_ACTIVATION_KIND.FIRST_USE, candidateSessionId: 'other', now: 120 }), null, 'only one activation at a time')
  assert.equal(requestOwnerSessionRollover(s, { now: 130, force: true }).ok, false, 'cannot request rollover while another activation is running')
  assert.equal(markOwnerActivationPhase(s, { id: 'wrong-id', phase: OWNER_ACTIVATION_PHASE.SWITCHING, now: 140 }), null)
  const sw = markOwnerActivationPhase(s, { id: act.id, phase: OWNER_ACTIVATION_PHASE.SWITCHING, oralClueCount: 2, oralClueMode: 'extracted', now: 150 })
  assert.equal(sw.phase, OWNER_ACTIVATION_PHASE.SWITCHING); assert.equal(sw.oralClueCount, 2)
  assert.ok(ownerActivationLabel(OWNER_ACTIVATION_KIND.ROLLOVER).includes('换大总管'))
  recordOwnerRolloverOutcome(s, { request: s.d.state.ownerSessionRotation, status: OWNER_ROLLOVER_STATUS.EXPIRED, error: 'waited too long', now: 200 })
  assert.equal(s.d.state.ownerSessionRotation.status, OWNER_ROLLOVER_STATUS.EXPIRED)
  assert.equal(s.d.state.ownerSessionActivation, undefined, 'terminal rollover outcome clears its activation')
  assert.ok(ownerRolloverStatusLabel(OWNER_ROLLOVER_STATUS.EXPIRED).includes('超时'))
  assert.ok(s.d.audit.some((a) => a.type === 'owner_session_rollover_expired'))
  // 换会话成功收尾：由状态模块统一写 lastOwnerRotation / patrol 标志 / 清请求；巡检标志也由模块清。
  const s2 = mem(); requestOwnerSessionRollover(s2, { now: 100, reason: 'manual' })
  const a2 = startOwnerActivation(s2, { kind: OWNER_ACTIVATION_KIND.ROLLOVER, fromSessionId: 'owner-old', candidateSessionId: 'cand-2', requestedAt: 100, reason: 'manual', now: 110 })
  const sw2 = markOwnerActivationPhase(s2, { id: a2.id, phase: OWNER_ACTIVATION_PHASE.SWITCHING, oralClueCount: 2, oralClueMode: 'extracted', now: 120 })
  finalizeOwnerActivation(s2, { activation: sw2, now: 300 })
  assert.equal(s2.d.state.ownerSessionRotation, undefined); assert.equal(s2.d.state.ownerSessionActivation, undefined)
  assert.equal(s2.d.state.lastOwnerRotation.fromSessionId, 'owner-old'); assert.equal(s2.d.state.lastOwnerRotation.toSessionId, 'cand-2'); assert.equal(s2.d.state.lastOwnerRotation.oralClueCount, 2)
  assert.equal(s2.d.state.ownerRolloverPatrolPending.sessionId, 'cand-2')
  clearOwnerRolloverPatrol(s2); assert.equal(s2.d.state.ownerRolloverPatrolPending, undefined)
  // 首次创建/工作区修复共用 activation 收尾，但是各自写对应审计与清理；abandon 可重置重试节流。
  const s3 = mem(); s3.d.state.ownerSessionTryAt = 500; s3.d.state.ownerRotateTryAt = 600
  const a3 = startOwnerActivation(s3, { kind: OWNER_ACTIVATION_KIND.FIRST_USE, candidateSessionId: 'first-new', workspaceId: 'w1', workspace: '工作区', path: 'D:\\x', now: 10 })
  const sw3 = markOwnerActivationPhase(s3, { id: a3.id, phase: OWNER_ACTIVATION_PHASE.SWITCHING, now: 20 })
  finalizeOwnerActivation(s3, { activation: sw3, now: 30 })
  assert.equal(s3.d.state.ownerSessionTryAt, 0); assert.ok(s3.d.audit.some((a) => a.type === 'owner_session_created' && a.sessionId === 'first-new'))
  assert.equal(s3.d.state.ownerRolloverPatrolPending, undefined)
  const s4 = mem(); s4.d.state.ownerSessionTryAt = 500; s4.d.state.ownerRotateTryAt = 600
  const a4 = startOwnerActivation(s4, { kind: OWNER_ACTIVATION_KIND.WORKSPACE_REPAIR, fromSessionId: 'repair-old', candidateSessionId: 'repair-new', workspaceId: 'w2', workspace: '工作区', path: 'D:\\x', now: 10 })
  finalizeOwnerActivation(s4, { activation: a4, now: 30 })
  assert.ok(s4.d.state.pendingOwnerCleanup.includes('repair-old')); assert.ok(s4.d.audit.some((a) => a.type === 'owner_session_rotated' && a.from === 'repair-old' && a.to === 'repair-new'))
  assert.equal(s4.d.state.ownerSessionTryAt, 0); assert.equal(s4.d.state.ownerRotateTryAt, 0)
  const s5 = mem(); s5.d.state.ownerSessionActivation = { id: 'abandon-me', kind: OWNER_ACTIVATION_KIND.FIRST_USE, candidateSessionId: 'cand-x' }; s5.d.state.ownerSessionTryAt = 999
  abandonOwnerActivation(s5, { id: 'abandon-me', resetRetry: true, reason: 'recovered_cleanup' })
  assert.equal(s5.d.state.ownerSessionActivation, undefined); assert.equal(s5.d.state.ownerSessionTryAt, 0); assert.ok(s5.d.audit.some((a) => a.type === 'owner_session_activation_abandoned'))
  assert.ok(ownerWelcomeText().includes('大总管上线') && ownerWelcomeText().includes('【说人话 · 必须遵守】'))
  assert.ok(ownerWelcomeText(buildWorkspaceRepairNote('old-sid', { title: '工作区' })).includes('[工作区归属修正]'))
  const log = [
    JSON.stringify({ type: 'session', id: 's-meta', cwd: 'D:\\x', createdAt: 123, agentPreset: 'custom', delegationDepth: 2 }),
    JSON.stringify({ type: 'session/title', data: { title: '标题' } }),
    JSON.stringify({ type: 'user/message', data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: '系统注入' }] } }),
    JSON.stringify({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '老板真话' }] } }),
    JSON.stringify({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '助手回复' }] } } }),
  ].join('\n')
  const parsed = parseDshSessionLog(log)
  assert.deepEqual(parsed.meta, { id: 's-meta', title: '标题', cwd: 'D:\\x', createdAt: 123, preset: 'custom', depth: 2, lastEventAt: 0, eventCount: 5, assistantCount: 1, userCount: 1, lastTurnEndAt: 0, lastTurnEndKind: '', lastUserAt: 0, lastAssistantAt: 0, lastUserText: '老板真话', lastAssistantText: '助手回复', outcome: '' })
  assert.deepEqual(parsed.messages, [{ role: 'user', text: '老板真话' }, { role: 'assistant', text: '助手回复' }])
})

await ok('N17 owner lifecycle state module: versioned normalization, retry throttle, cleanup queue, failure rate-limit audit and boss-readable issue text', () => {
  const norm = normalizeOwnerLifecycleState({ previousOwnerSessions: ['old', 'old', ' failed '], pendingOwnerCleanup: ['new'], ownerSessionTryAt: '42', ownerSessionRotation: { status: 'requested', requestedAt: 7 }, ownerSessionActivation: null })
  assert.equal(norm.ownerLifecycleVersion, OWNER_LIFECYCLE_VERSION)
  assert.deepEqual(norm.pendingOwnerCleanup, ['new', 'old', 'failed'])
  assert.equal(norm.previousOwnerSessions, undefined)
  assert.equal(getOwnerRotation(norm).status, 'requested'); assert.equal(getOwnerActivation(norm), null)
  assert.equal(getOwnerLastRotation(norm), null); assert.equal(getOwnerRolloverPatrol(norm), null)
  assert.deepEqual(getOwnerArchiveFailures(norm), {}); assert.equal(getOwnerBacklogFailure(norm), null)
  assert.equal(getOwnerRetryAt({ ownerSessionTryAt: 100, ownerRotateTryAt: 200 }, OWNER_RETRY_KIND.FIRST_USE), 100)
  assert.equal(getOwnerRetryAt({ ownerSessionTryAt: 100, ownerRotateTryAt: 200 }, OWNER_RETRY_KIND.WORKSPACE_REPAIR), 200)
  const s = mem()
  s.d.settings.channels.sessionId = 'current'
  assert.equal(queueOwnerCleanup(s, 'current'), false, 'never queue the current owner'); assert.equal(queueOwnerCleanup(s, 'old-clean', 'test'), true)
  assert.equal(queueOwnerCleanup(s, 'old-clean', 'test'), false); assert.deepEqual(s.d.state.pendingOwnerCleanup, ['old-clean'])
  removeOwnerCleanupEntries(s, ['old-clean']); assert.deepEqual(s.d.state.pendingOwnerCleanup, [])
  markOwnerRetry(s, OWNER_RETRY_KIND.FIRST_USE, 123); assert.equal(getOwnerRetryAt(s.d.state, OWNER_RETRY_KIND.FIRST_USE), 123)
  markOwnerRetry(s, OWNER_RETRY_KIND.WORKSPACE_REPAIR, 456); assert.equal(getOwnerRetryAt(s.d.state, OWNER_RETRY_KIND.WORKSPACE_REPAIR), 456)
  clearOwnerRetry(s, OWNER_RETRY_KIND.FIRST_USE); assert.equal(getOwnerRetryAt(s.d.state, OWNER_RETRY_KIND.FIRST_USE), 0); assert.equal(getOwnerRetryAt(s.d.state, OWNER_RETRY_KIND.WORKSPACE_REPAIR), 456)
  clearOwnerRetry(s, OWNER_RETRY_KIND.WORKSPACE_REPAIR); assert.equal(getOwnerRetryAt(s.d.state, OWNER_RETRY_KIND.WORKSPACE_REPAIR), 0); assert.equal(getOwnerRetryAt(s.d.state, OWNER_RETRY_KIND.FIRST_USE), 0)
  const t = 10_000_000
  noteOwnerArchiveFailure(s, { sessionId: 'old-fail', error: new Error('disk issue'), now: t })
  noteOwnerArchiveFailure(s, { sessionId: 'old-fail', error: new Error('disk again'), now: t + 1000 })
  let aa = s.d.audit.filter((a) => a.type === 'owner_session_archive_failed')
  assert.equal(aa.length, 1, 'archive failure audit is throttled inside 10 minutes')
  assert.equal(getOwnerArchiveFailures(s.d.state)['old-fail'].attempts, 2); assert.equal(aa[0].attempts, 1)
  assert.ok(ownerLifecycleIssueText(s.d.state).includes('旧会话清理暂时失败 1 个') && ownerLifecycleIssueText(s.d.state).includes('disk again'))
  noteOwnerArchiveFailure(s, { sessionId: 'old-fail', error: 'disk third', now: t + 11 * 60000 })
  aa = s.d.audit.filter((a) => a.type === 'owner_session_archive_failed')
  assert.equal(aa.length, 2, 'audit repeats after the 10-minute window')
  assert.equal(getOwnerArchiveFailures(s.d.state)['old-fail'].attempts, 3)
  markOwnerArchiveSuccess(s, ['old-fail']); assert.deepEqual(getOwnerArchiveFailures(s.d.state), {})
  assert.ok(!ownerLifecycleIssueText(s.d.state).includes('旧会话清理'))
  noteOwnerBacklogFailure(s, { sessionId: 'owner-1', error: 'send failed', now: t })
  noteOwnerBacklogFailure(s, { sessionId: 'owner-1', error: 'send failed 2', now: t + 1000 })
  let ba = s.d.audit.filter((a) => a.type === 'owner_backlog_delivery_failed')
  assert.equal(ba.length, 1, 'backlog failure audit is throttled inside 10 minutes')
  assert.equal(getOwnerBacklogFailure(s.d.state).attempts, 2)
  assert.ok(ownerLifecycleIssueText(s.d.state).includes('未读积压投递失败 2 次') && ownerLifecycleIssueText(s.d.state).includes('send failed 2'))
  clearOwnerBacklogFailure(s); assert.equal(getOwnerBacklogFailure(s.d.state), null); assert.equal(ownerLifecycleIssueText(s.d.state), '')
  noteOwnerArchiveFailure(s, { sessionId: 'x', error: 'x', now: t }); clearOwnerArchiveFailures(s); assert.deepEqual(getOwnerArchiveFailures(s.d.state), {})
  assert.equal(ownerLifecycleIssueText({}), '')
})

console.log(`\n${passed} session rollover checks passed`)
