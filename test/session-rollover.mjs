import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { OWNER_ROLLOVER_RATIO, OWNER_ROLLOVER_COOLDOWN_MS, OWNER_ROLLOVER_STATUS, OWNER_ROLLOVER_PHASE, ownerPressureRatio, ownerSessionBusy, shouldAutoRequestOwnerRollover, requestOwnerSessionRollover, rolloverRequestBlockReason, ownerRolloverStatusLabel, markOwnerRolloverPhase, recordOwnerRolloverOutcome } from '../lib/owner-rollover.js'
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

await ok('N17 explicit rollover state machine: phase checkpoints, terminal outcomes, Chinese labels, unified boot prompt and shared DSH parser', () => {
  const s = mem()
  const r = requestOwnerSessionRollover(s, { now: 100, reason: 'manual' })
  assert.equal(r.ok, true); assert.equal(r.request.phase, OWNER_ROLLOVER_PHASE.WAITING)
  assert.ok(ownerRolloverStatusLabel(OWNER_ROLLOVER_STATUS.REQUESTED).includes('已安排'))
  assert.ok(rolloverRequestBlockReason({ status: OWNER_ROLLOVER_STATUS.REQUESTED }).length > 0)
  assert.ok(rolloverRequestBlockReason({ status: OWNER_ROLLOVER_STATUS.FAILED }).length > 0)
  assert.equal(rolloverRequestBlockReason({ status: OWNER_ROLLOVER_STATUS.FAILED }, { force: true }), '')
  assert.equal(rolloverRequestBlockReason({ status: OWNER_ROLLOVER_STATUS.EXPIRED }), '')
  assert.ok(rolloverRequestBlockReason({ status: 'unknown' }).length > 0)
  const c = markOwnerRolloverPhase(s, { requestedAt: 100, phase: OWNER_ROLLOVER_PHASE.CANDIDATE_CREATED, candidateSessionId: 'cand-1' })
  assert.equal(c.phase, OWNER_ROLLOVER_PHASE.CANDIDATE_CREATED); assert.equal(c.candidateSessionId, 'cand-1')
  assert.equal(markOwnerRolloverPhase(s, { requestedAt: 999, phase: OWNER_ROLLOVER_PHASE.SWITCHING, candidateSessionId: 'wrong' }), null, 'stale requestedAt cannot mutate a newer request')
  const sw = markOwnerRolloverPhase(s, { requestedAt: 100, phase: OWNER_ROLLOVER_PHASE.SWITCHING, oralClueCount: 2, oralClueMode: 'extracted' })
  assert.equal(sw.phase, OWNER_ROLLOVER_PHASE.SWITCHING); assert.equal(sw.oralClueCount, 2)
  recordOwnerRolloverOutcome(s, { request: sw, status: OWNER_ROLLOVER_STATUS.EXPIRED, error: 'waited too long', now: 200 })
  assert.equal(s.d.state.ownerSessionRotation.status, OWNER_ROLLOVER_STATUS.EXPIRED)
  assert.equal(s.d.state.ownerSessionRotation.phase, undefined)
  assert.ok(ownerRolloverStatusLabel(OWNER_ROLLOVER_STATUS.EXPIRED).includes('超时'))
  assert.ok(s.d.audit.some((a) => a.type === 'owner_session_rollover_expired'))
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
  assert.deepEqual(parsed.meta, { id: 's-meta', title: '标题', cwd: 'D:\\x', createdAt: 123, preset: 'custom', depth: 2 })
  assert.deepEqual(parsed.messages, [{ role: 'user', text: '老板真话' }, { role: 'assistant', text: '助手回复' }])
})

console.log(`\n${passed} session rollover checks passed`)
