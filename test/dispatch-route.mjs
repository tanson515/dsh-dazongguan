import './isolate-env.mjs'
// 派活路由守卫回归（2026-12-29 大总管派错会话事故）：
// 同一任务自动回原会话、错 session/跨 agent 拒绝、dsh 不带 session 拒绝并指引用 sessions 索引找回原维护会话、
// 显式 newSession:true 才能在原 agent 新开会话；列表从了解你索引兜底 DSH 近期会话。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { normalizeAgentName, originalSessionOfTask, planDispatchRoute, recentAgentSessions, formatDispatchSessions, taskCancelPatch, visibleDshSessions, isInternalDshSession } from '../lib/dispatch-route.js'
import { dispatchMessageHash, findNewDshSession } from '../lib/dispatch-session-bind.js'
import { buildDispatchLink } from '../lib/resume.js'
import { compactToolSchema } from '../lib/tool-schema-compact.js'
import { parsePatrolDecision, HEARTBEAT_WORKER_MAX_TOKENS, HEARTBEAT_NOTIFY_COOLDOWN_MS } from '../lib/heartbeat.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok -', name) }
  catch (e) { console.error('FAIL -', name, '\n ', e?.stack || e); process.exitCode = 1 }
}

await ok('normalizeAgentName：兼容 dsh · cordis / d70/opencode / opencode/game-build', () => {
  assert.equal(normalizeAgentName('dsh'), 'dsh')
  assert.equal(normalizeAgentName('dsh · cordis'), 'dsh')
  assert.equal(normalizeAgentName('d70/opencode'), 'opencode')
  assert.equal(normalizeAgentName('opencode/game-build'), 'opencode')
  assert.equal(normalizeAgentName(' Hermes · default '), 'hermes')
})

await ok('originalSessionOfTask：优先 dispatchSession，其次 sessionId/唯一 sessionIds/sessionKeys；多个会话判 ambiguous', () => {
  assert.equal(originalSessionOfTask({ dispatchSession: 'session-auto', sessionId: 'session-old' }).session, 'session-auto')
  assert.equal(originalSessionOfTask({ sessionId: 'session-id' }).session, 'session-id')
  assert.equal(originalSessionOfTask({ sessionKeys: ['dsh:session-from-key'] }).session, 'session-from-key')
  assert.equal(originalSessionOfTask({ sessionIds: ['opencode:abc'] }).candidates[0], 'opencode:abc')
  const multi = originalSessionOfTask({ sessionIds: ['a', 'b'] })
  assert.equal(multi.session, ''); assert.equal(multi.ambiguous, true)
  assert.equal(originalSessionOfTask({ dispatchSession: 'a', sessionIds: ['a', 'b'] }).session, 'a')
})

await ok('planDispatchRoute：已有任务不带 session 自动回原会话；传错 session/改派别的 agent 直接拒绝', () => {
  const task = { id: 'task-1', agent: 'dsh', dispatchSession: 'session-7d376310-77e3-4143-9206-a6038f045a8a' }
  const auto = planDispatchRoute({ existingTask: task, agent: 'dsh', session: '' })
  assert.equal(auto.ok, true); assert.equal(auto.session, 'session-7d376310-77e3-4143-9206-a6038f045a8a'); assert.equal(auto.autoSession, true); assert.equal(auto.isNewSession, false)
  const wrong = planDispatchRoute({ existingTask: task, agent: 'dsh', session: 'session-a99ac07f-b449-4294-bf91-da14b3c5fc84' })
  assert.equal(wrong.ok, false); assert.ok(wrong.error.includes('原会话是 session-7d376310'))
  const cross = planDispatchRoute({ existingTask: { ...task, agent: 'opencode' }, agent: 'dsh' })
  assert.equal(cross.ok, false); assert.ok(cross.error.includes('不能改派'))
  const sameComposite = planDispatchRoute({ existingTask: { ...task, agent: 'dsh · cordis' }, agent: 'dsh' })
  assert.equal(sameComposite.ok, true); assert.equal(sameComposite.autoSession, true)
  // sessionKeys 回退
  const keyOnly = planDispatchRoute({ existingTask: { id: 'task-k', agent: 'dsh', sessionKeys: ['dsh:session-k'] }, agent: 'dsh' })
  assert.equal(keyOnly.ok, true); assert.equal(keyOnly.session, 'session-k'); assert.equal(keyOnly.autoSession, true)
})

await ok('planDispatchRoute：防静默新开 DSH 会话；新会话仅 newSession:true + cwd；已派过但找不到原会话不静默新建', () => {
  // 事故原型：existingTaskId=task-1030，agent=dsh，漏传 session（任务当时无任何会话字段）
  const freshTask = { id: 'task-1030', agent: 'dsh', title: '查清大总管漏读...' }
  const blocked = planDispatchRoute({ existingTask: freshTask, agent: 'dsh', cwd: 'D:/DSH Workspace/dsh-dazongguan' })
  assert.equal(blocked.ok, false); assert.ok(blocked.error.includes('action=sessions agent=dsh') && blocked.error.includes('newSession:true'))
  const explicit = planDispatchRoute({ existingTask: freshTask, agent: 'dsh', newSession: true, cwd: 'D:/DSH Workspace/dsh-dazongguan' })
  assert.equal(explicit.ok, true); assert.equal(explicit.session, ''); assert.equal(explicit.isNewSession, true); assert.equal(explicit.explicitNewSession, true); assert.ok(explicit.warning.includes('不是续接'))
  const explicitNoCwd = planDispatchRoute({ existingTask: freshTask, agent: 'dsh', newSession: true })
  assert.equal(explicitNoCwd.ok, false); assert.ok(explicitNoCwd.error.includes('必须传 cwd'))
  // 已有派活记录（meshTaskId/continued）却查不到原会话 → 不能静默再开
  for (const prior of [{ meshTaskId: 't_old' }, { continued: true }, { dispatchResumed: true }]) {
    const r = planDispatchRoute({ existingTask: { ...freshTask, ...prior }, agent: 'dsh' })
    assert.equal(r.ok, false); assert.ok(r.error.includes('已有派活记录但查不到原会话'))
  }
  // 没有 existingTask 的 dsh 无 session 同样拒绝；显式 newSession+cwd 才允许
  const bareDsh = planDispatchRoute({ agent: 'dsh' })
  assert.equal(bareDsh.ok, false); assert.ok(bareDsh.error.includes('action=sessions agent=dsh'))
  assert.equal(planDispatchRoute({ agent: 'dsh', newSession: true }).ok, false)
  assert.equal(planDispatchRoute({ agent: 'dsh', newSession: true, cwd: 'D:/DSH Workspace' }).ok, true)
  // 同时传 session 与 newSession → 拒绝
  assert.equal(planDispatchRoute({ agent: 'dsh', session: 'session-x', newSession: true }).ok, false)
  // 其他 agent：已有任务首次派活可新建但需明确提示；显式新会话也允许
  const oc = planDispatchRoute({ existingTask: { id: 'task-oc', agent: 'opencode' }, agent: 'opencode' })
  assert.equal(oc.ok, true); assert.equal(oc.isNewSession, true); assert.equal(oc.explicitNewSession, false)
  const autoExistingNew = planDispatchRoute({ existingTask: { id: 'task-oc', agent: 'opencode', dispatchSession: 'ses_orig' }, agent: 'opencode', newSession: true })
  assert.equal(autoExistingNew.ok, true); assert.equal(autoExistingNew.explicitNewSession, true); assert.equal(autoExistingNew.priorSession, 'ses_orig')
  // 显式单个 session 但非原会话：existingTask 拒绝；没有原会话则接受
  assert.equal(planDispatchRoute({ existingTask: freshTask, agent: 'dsh', session: 'session-7d376310' }).ok, true)
})

await ok('recentAgentSessions：从了解你索引列 dsh 会话（含「大总管开发和维护」可被找回），按更新时间倒序 limit', () => {
  const ledger = { sessionMeta: {
    'dsh:session-7d376310-77e3-4143-9206-a6038f045a8a': { id: 'session-7d376310-77e3-4143-9206-a6038f045a8a', agent: 'dsh', title: '大总管开发和维护', cwd: 'D:/DSH Workspace', updatedAt: 2000 },
    'dsh:session-other': { id: 'session-other', agent: 'dsh', title: '其他 DSH 会话', cwd: 'D:/DSH Workspace', updatedAt: 1000 },
    'opencode:ses_1': { id: 'ses_1', agent: 'opencode', title: 'opencode 会话', updatedAt: 3000 },
    'hermes:h1': { id: 'h1', agent: 'hermes', title: 'Hermes 会话', updatedAt: 2500 },
  } }
  const list = recentAgentSessions(ledger, 'dsh', 10)
  assert.deepEqual(list.map((x) => x.id), ['session-7d376310-77e3-4143-9206-a6038f045a8a', 'session-other'])
  assert.equal(list[0].title, '大总管开发和维护')
  assert.equal(recentAgentSessions(ledger, 'dsh · cordis', 1)[0].id, 'session-7d376310-77e3-4143-9206-a6038f045a8a')
  assert.equal(recentAgentSessions(ledger, 'opencode', 10)[0].id, 'ses_1')
  assert.equal(recentAgentSessions(ledger, 'hermes', 10).length, 1)
  assert.equal(recentAgentSessions(ledger, 'none', 10).length, 0)
  // 已归档会话不再出现在候选列表（归档历史误开会话后从 action=sessions 消失）
  assert.deepEqual(recentAgentSessions(ledger, 'dsh', 10, ['session-7d376310-77e3-4143-9206-a6038f045a8a']).map((x) => x.id), ['session-other'])
})

await ok('buildDispatchLink：自动续接写回原会话与 sessionAuto；显式新会话保留原会话记录为 previousDispatchSession 并取消续接标记', () => {
  const task = { id: 'task-1', status: 'doing', agent: 'dsh', dispatchSession: 'session-7d376310-77e3-4143-9206-a6038f045a8a', sessionId: 'session-7d376310-77e3-4143-9206-a6038f045a8a' }
  const auto = buildDispatchLink(task, { agent: 'dsh', meshTaskId: 'mesh-auto', session: 'session-7d376310-77e3-4143-9206-a6038f045a8a', now: 1000, autoSession: true })
  assert.equal(auto.dispatchSession, 'session-7d376310-77e3-4143-9206-a6038f045a8a'); assert.equal(auto.continued, true); assert.equal(auto.dispatchResumed, true); assert.equal(auto.sessionAuto, true); assert.equal(auto.explicitNewSession, false)
  assert.equal(auto.status, undefined, 'link never changes task status')
  const fresh = buildDispatchLink(task, { agent: 'dsh', meshTaskId: 'mesh-new', session: '', cwd: 'D:/x', now: 1000, explicitNewSession: true })
  assert.equal(fresh.dispatchSession, ''); assert.equal(fresh.continued, false); assert.equal(fresh.dispatchResumed, false); assert.equal(fresh.explicitNewSession, true); assert.equal(fresh.previousDispatchSession, 'session-7d376310-77e3-4143-9206-a6038f045a8a')
  const legacy = buildDispatchLink({ id: 't', status: 'paused', dispatchSession: 'old' }, { agent: 'opencode', meshTaskId: 'm', session: 'old', now: 2000 })
  assert.equal(legacy.continued, true); assert.equal(legacy.dispatchResumed, true)
  const newLink = buildDispatchLink(task, { agent: 'dsh', meshTaskId: 'm-new', session: '', cwd: 'D:/DSH Workspace', messageHash: 'hash123', startedAt: 123456, pendingSessionBind: true, explicitNewSession: true, now: 3000 })
  assert.equal(newLink.pendingSessionBind, true); assert.equal(newLink.dispatchStartedAt, 123456); assert.equal(newLink.dispatchMessageHash, 'hash123'); assert.equal(newLink.dispatchCwd, 'D:/DSH Workspace'); assert.equal(newLink.sessionBoundAt, 0); assert.equal(newLink.explicitNewSession, true)
})

await ok('SELF-REVIEW 2026-12-29: dispatchMessageHash + findNewDshSession 精确定位显式新开的 DSH 会话（时间+cwd+首条消息 hash；排除旧会话）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dzg-dsh-bind-'))
  const now = Date.now()
  const msg = '新开会话回写测试\n第二行'
  const makeSession = (sid, { cwd = 'D:/DSH Workspace', title = '测试会话', createdAt = now - 500, text = msg } = {}) => {
    const dir = path.join(root, 'sessions', '--ws--', sid)
    fs.mkdirSync(dir, { recursive: true })
    const lines = [
      { type: 'session', id: sid, cwd, createdAt, agentPreset: 'default' },
      { type: 'session/title', time: now - 400, data: { title } },
      { type: 'user/message', time: now - 300, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n'
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), lines, 'utf8')
  }
  try {
    makeSession('session-good-bind', { title: '新开的维护会话' })
    makeSession('session-wrong-cwd', { cwd: 'D:/Other' })
    makeSession('session-wrong-msg', { text: '别的任务消息' })
    const hash = dispatchMessageHash(msg.replace(/\n/g, '\r\n') + '\n') // CRLF/尾空白归一
    assert.equal(hash, dispatchMessageHash(msg))
    const found = findNewDshSession({ dshHome: root, since: now - 1000, cwd: 'D:\\DSH Workspace', messageHash: hash })
    assert.equal(found?.id, 'session-good-bind'); assert.equal(found?.title, '新开的维护会话')
    assert.equal(findNewDshSession({ dshHome: root, since: now - 1000, cwd: 'D:/DSH Workspace', messageHash: hash, excludeIds: ['session-good-bind'] }), null)
    assert.equal(findNewDshSession({ dshHome: root, since: now + 100000, cwd: 'D:/DSH Workspace', messageHash: hash }), null, '派活时间之前的旧会话不认领')
    assert.equal(findNewDshSession({ dshHome: root, since: now - 1000, cwd: 'D:/Other', messageHash: hash })?.id, 'session-wrong-cwd')
    assert.equal(findNewDshSession({ dshHome: root, since: now - 1000, cwd: 'D:/DSH Workspace', messageHash: dispatchMessageHash('no such message') }), null)
  } finally {
    const resolved = path.resolve(root); const tmp = path.resolve(os.tmpdir())
    if (resolved.startsWith(tmp + path.sep)) fs.rmSync(resolved, { recursive: true, force: true })
  }
})

await ok('SELF-REVIEW 2026-12-29: formatDispatchSessions/taskCancelPatch 支持 agent-mesh 0.3.0 原生会话列表与取消同步（活动卡 waiting，完成/暂停卡保留状态）', () => {
  const rows = [
    { id: 'session-a', title: '原会话', updatedAt: 1798559999000, cwd: 'D:/DSH Workspace', running: true },
    { id: 'session-b', name: '旧格式', updated: '2026-12-29T21:00:00Z' },
  ]
  const text = formatDispatchSessions(rows)
  assert.ok(text.includes('session-a · 原会话 ·') && text.includes('D:/DSH Workspace') && text.includes('运行中'))
  assert.ok(text.includes('session-b · 旧格式 · 2026-12-29T21:00:00Z'))
  assert.equal(formatDispatchSessions([]), '')
  // 2026-12-30 实测 0.3.0 原生列表混入 mnemon-run-v1-* 内部运行会话，会挤掉真正的原维护会话；派活查询必须过滤。
  assert.equal(isInternalDshSession({ id: 'mnemon-run-v1-f7f808c3' }), true)
  assert.equal(isInternalDshSession({ id: 'mnemon-review-owner-v1-abc' }), true)
  assert.equal(isInternalDshSession({ id: 'session-7d376310-77e3-4143-9206-a6038f045a8a' }), false)
  const visible = visibleDshSessions([
    { id: 'mnemon-run-v1-a' }, { id: 'session-real', title: '真实会话' }, { id: 'mnemon-task-v1-b' }, { id: 'mnemon-review-v1-c' },
  ], 12)
  assert.deepEqual(visible.map((x) => x.id), ['session-real'])
  const meshTask = { id: 't_cancel', status: 'cancelled', cancelledAt: '2026-12-30T00:01:00.000Z', cancelReason: 'user' }
  const active = taskCancelPatch({ id: 'task-1', status: 'doing', meshTaskId: 't_cancel', nextStep: '正在执行' }, meshTask, 1798559000000)
  assert.equal(active.status, 'waiting'); assert.equal(active.meshStatus, 'cancelled'); assert.equal(active.trackedDone, true); assert.equal(active.notified, true); assert.equal(active.pendingSessionBind, false); assert.ok(active.nextStep.includes('已取消'))
  const review = taskCancelPatch({ id: 'task-2', status: 'review', meshTaskId: 't_cancel', nextStep: '等确认' }, meshTask, 1798559000000)
  assert.equal(review.status, undefined, 'non-active task status preserved'); assert.equal(review.nextStep, undefined); assert.equal(review.meshStatus, 'cancelled'); assert.equal(review.pendingSessionBind, false)
  assert.equal(taskCancelPatch({ id: 'task-3', status: 'doing', meshTaskId: 'other' }, meshTask, 1), null)
})

await ok('工具源码：dazongguan_dispatch 带 newSession 参数/自动路由守卫/DSH 会话索引兜底/明确续接或新建文案', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(src.includes('planDispatchRoute(') && src.includes('recentAgentSessions('))
  assert.ok(src.includes('newSession: { type: \'boolean\'') && src.includes('防错派）】'))
  assert.ok(src.includes('已自动续接任务记录的原会话') && src.includes('⚠ 未指定 session，已在'))
  const help = fs.readFileSync(new URL('../lib/tool-help.js', import.meta.url), 'utf8')
  assert.ok(help.includes('newSession:true') && help.includes('dsh 不带 session 默认拒绝'))
  const guide = fs.readFileSync(new URL('../lib/insight.js', import.meta.url), 'utf8')
  assert.ok(guide.includes('dsh 优先用 agent-mesh 0.3.0+ 原生列表') && guide.includes('旧网关回退了解你索引') && guide.includes('newSession:true + cwd') && guide.includes('⚠ 新建会话（不是续接）'), 'injected dispatch guide must teach auto-resume, native sessions, and explicit newSession for dsh')
  const eng = fs.readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8')
  assert.ok(eng.includes('findNewDshSession') && eng.includes('dispatch_session_bound') && eng.includes('patch.dispatchSession = boundSession'), 'tracker must write back explicit new-session ids')
  const idx = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(idx.includes('dispatchMessageHash(dispatchMessage)') && idx.includes('pendingSessionBind') && idx.includes('新会话 id 会自动回写到任务'))
  assert.ok(idx.includes("'send', 'status', 'agents', 'tasks', 'sessions', 'cancel'") && idx.includes("'/tasks/' + encodeURIComponent(meshTaskId) + '/cancel'") && idx.includes('visibleDshSessions(d.sessions || [], 12)') && idx.includes('当前 agent-mesh 网关不支持取消'), '大总管必须优先原生 DSH 列表（过滤 mnemon 内部运行会话）并接入 cancel 接口且对旧网关给出明确提示')
})

await ok('SELF-REVIEW 2026-12-30: compactToolSchema 只压缩描述文案，保留参数名/类型/必填/枚举与关键提示', () => {
  const input = {
    name: 'dazongguan_dispatch', description: '很长的旧描述'.repeat(100),
    parameters: { type: 'object', required: ['action'], additionalProperties: false, properties: {
      action: { type: 'string', enum: ['send', 'cancel'], description: '很长的动作说明'.repeat(20) },
      message: { type: 'string', description: '很长的 message 说明'.repeat(100) },
      newSession: { type: 'boolean', description: '很长的新会话说明'.repeat(100) },
      extra: { type: 'string', description: '短说明' },
    } },
  }
  const out = compactToolSchema(input)
  assert.ok(out.description.length < input.description.length && out.description.includes('派活/续接'))
  assert.ok(out.parameters.required.includes('action') && out.parameters.properties.action.enum.includes('cancel'))
  assert.equal(out.parameters.properties.action.description, 'send|status|agents|tasks|sessions|cancel')
  assert.equal(out.parameters.properties.message.description, '任务说明')
  assert.ok(out.parameters.properties.newSession.description.includes('newSession'))
  assert.equal(out.parameters.properties.extra.description, '短说明', 'short helpful descriptions kept')
  assert.equal(JSON.stringify(out).length < JSON.stringify(input).length * 0.5, true, 'schema should shrink at least half')
  assert.equal(input.description.length, '很长的旧描述'.repeat(100).length, 'original tool object not mutated')
  const idx = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(idx.includes('compactToolSchemas(tools)') && idx.includes('for (const def of modelTools)'), 'registration uses compacted model tools')
})

await ok('SELF-REVIEW 2026-12-30 16:27 实机回退：巡检工人 maxTokens 提到 1600；标准 JSON/markdown/长思考/截断 JSON 都能稳定解析，只有真空/真坏输出才兜底', () => {
  assert.ok(HEARTBEAT_WORKER_MAX_TOKENS >= 1200, 'worker maxTokens must leave room for reasoning + JSON (450 was too tight)')
  assert.ok(HEARTBEAT_NOTIFY_COOLDOWN_MS >= 3600000)
  const silent = parsePatrolDecision('{"notify":false,"reason":"没有具体需推进事项"}')
  assert.equal(silent.notify, false); assert.equal(silent.fallback, false); assert.equal(silent.parseMode, 'json')
  const notify = parsePatrolDecision('{"notify":true,"title":"跟进任务","message":"任务已停滞需要核实","nextStep":"先看任务再决定","priority":"normal"}')
  assert.equal(notify.notify, true); assert.equal(notify.fallback, false); assert.equal(notify.title, '跟进任务'); assert.equal(notify.nextStep, '先看任务再决定')
  // 包在 markdown 围栏里
  const fenced = parsePatrolDecision('```json\n{"notify":false,"reason":"无事"}\n```')
  assert.equal(fenced.notify, false); assert.equal(fenced.fallback, false); assert.equal(fenced.parseMode, 'json-fenced')
  // 长思考里出现示例 JSON，最终 JSON 在后：应取最后一个有效决策，不能把示例当答案
  const withReasoning = parsePatrolDecision('思考：若没事应输出 {"notify":false,"reason":"示例"}。\n但今天有明确待办，最终输出：\n```json\n{"notify":true,"title":"催办停滞任务","message":"任务 A 两天没更新，建议核实是否继续","nextStep":"查看任务 A"}\n```\n结束。')
  assert.equal(withReasoning.notify, true); assert.equal(withReasoning.fallback, false); assert.equal(withReasoning.title, '催办停滞任务')
  // 450 截断风格：JSON 未闭合但 notify 布尔值已完整 → 救回判断而不是误兜底
  const truncFalse = parsePatrolDecision('{"notify":false,"reason":"没有具体需要推动的事项，所有任务和关注都在正常范围')
  assert.equal(truncFalse.notify, false); assert.equal(truncFalse.fallback, false); assert.equal(truncFalse.parseMode, 'salvaged-boolean')
  const truncTrue = parsePatrolDecision('{"notify": true, "title": "推进等待任务", "message": "任务 A 已停滞，建议核实", "nextStep": "查看任务 A')
  assert.equal(truncTrue.notify, true); assert.equal(truncTrue.fallback, false); assert.equal(truncTrue.parseMode, 'salvaged-object'); assert.equal(truncTrue.message, '任务 A 已停滞，建议核实')
  // 尾逗号/代码围栏外的说明
  assert.equal(parsePatrolDecision('结果如下：{"notify":false,"reason":"没事",}').notify, false)
  // 真的空/真坏输出才兜底
  const empty = parsePatrolDecision('')
  assert.equal(empty.notify, true); assert.equal(empty.fallback, true); assert.equal(empty.parseMode, 'empty')
  const bad = parsePatrolDecision('今天天气不错，没有按格式输出')
  assert.equal(bad.notify, true); assert.equal(bad.fallback, true); assert.equal(bad.parseMode, 'unparseable')
  const noMsg = parsePatrolDecision('{"notify":true,"title":"只有标题"}')
  assert.equal(noMsg.notify, true); assert.equal(noMsg.fallback, true, 'notify=true without message still needs human verification')
  const eng = fs.readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8')
  assert.ok(eng.includes('rawHead') && eng.includes('rawTail') && eng.includes('parseMode') && eng.includes('finishKind'), 'worker audit must keep raw output head/tail, parse mode and finish reason for next diagnosis')
})

console.log(`\n${passed} dispatch-route checks passed`)
