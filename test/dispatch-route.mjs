// 派活路由守卫回归（2026-12-29 大总管派错会话事故）：
// 同一任务自动回原会话、错 session/跨 agent 拒绝、dsh 不带 session 拒绝并指引用 sessions 索引找回原维护会话、
// 显式 newSession:true 才能在原 agent 新开会话；列表从了解你索引兜底 DSH 近期会话。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { normalizeAgentName, originalSessionOfTask, planDispatchRoute, recentAgentSessions } from '../lib/dispatch-route.js'
import { buildDispatchLink } from '../lib/resume.js'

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
})

await ok('工具源码：dazongguan_dispatch 带 newSession 参数/自动路由守卫/DSH 会话索引兜底/明确续接或新建文案', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(src.includes('planDispatchRoute(') && src.includes('recentAgentSessions('))
  assert.ok(src.includes('newSession: { type: \'boolean\'') && src.includes('防错派）】'))
  assert.ok(src.includes('已自动续接任务记录的原会话') && src.includes('⚠ 未指定 session，已在'))
  const help = fs.readFileSync(new URL('../lib/tool-help.js', import.meta.url), 'utf8')
  assert.ok(help.includes('newSession:true') && help.includes('dsh 不带 session 默认拒绝'))
  const guide = fs.readFileSync(new URL('../lib/insight.js', import.meta.url), 'utf8')
  assert.ok(guide.includes('dsh 从了解你索引列近期会话') && guide.includes('newSession:true + cwd') && guide.includes('⚠ 新建会话（不是续接）'), 'injected dispatch guide must teach auto-resume and explicit newSession for dsh')
})

console.log(`\n${passed} dispatch-route checks passed`)
