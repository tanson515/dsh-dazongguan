// 「了解你」会话级归并 v2 回归：归属迁移/冻结、显式任务回填、LLM clusters 校验与兜底、
// 已归属项只刷自己的会话、旧项不变、影子模式不改可见台账、syncTasksFromLedger 复用任务/不删旧卡/新卡 review。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { normalizeSessionOwnership, findTaskForItem, taskSessionKeys } from '../lib/session-ownership.js'
import { mergeSessionScopedItems, diffSessionScopedShadow } from '../lib/session-merge.js'
import { finalizeInsight, syncTasksFromLedger, sessionFingerprint } from '../lib/insight.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok -', name) }
  catch (e) { console.error('FAIL -', name, '\n ', e?.stack || e); process.exitCode = 1 }
}
const T = new Date(2026, 11, 29, 20, 0, 0).getTime()
const mkS = (id, extra = {}) => ({ key: `${extra.agent || 'dsh'}:${id}`, id, agent: 'dsh', title: id, cwd: 'D:/DSH Workspace', updatedAt: T - 3600000, createdAt: T - 7200000, role: 'default', userCount: 1, lastAssistant: '', isSub: false, outcome: '', ...extra })
const cacheOf = (pairs) => {
  const cache = {}
  for (const [s, v] of pairs) cache[s.key] = { fp: 'x', state: v.state || 'continue', doing: v.doing || '', result: v.result || '', nextStep: v.nextStep || '', updatedAt: s.updatedAt }
  return cache
}
const clone = (x) => JSON.parse(JSON.stringify(x))
const semantic = (it) => ({ id: it.id, title: it.title, summary: it.summary, status: it.status, samples: it.samples || [], nextSteps: it.nextSteps || [], sessionKeys: it.sessionKeys || [], groups: it.groups || [], sessionCount: it.sessionCount, legacy: !!it.legacy, frozen: !!it.frozen, origin: it.origin || '' })
const fakeLlm = (textOrFn) => ({ calls: 0, async complete(prompt) { this.calls += 1; const out = typeof textOrFn === 'function' ? textOrFn(prompt) : textOrFn; if (out instanceof Error) throw out; return { text: out } } })

await ok('normalizeSessionOwnership：旧项无依据 → legacy+frozen 只读；显式任务 sessionId/sessionKeys 回填并解冻；progress 已有键保留；幂等', () => {
  const ledger = {
    items: [
      { id: 'wi:old', title: '旧任务', status: 'continue', groups: ['dsh::D:/DSH Workspace'] },
      { id: 'wi:bound', title: '显式绑定旧项', status: 'waiting', groups: ['dsh::D:/DSH Workspace'] },
      { id: 'wi:sess-a', title: '进度项', status: 'continue', sessionKeys: ['opencode:ses_a'], sessionIds: ['ses_a'], groups: ['opencode::D:/p'] },
    ],
    sessionMeta: { 'dsh:session-old': { id: 'session-old', agent: 'dsh' }, 'dsh:session-bound': { id: 'session-bound', agent: 'dsh' }, 'opencode:ses_a': { id: 'ses_a', agent: 'opencode' } },
    sessionOwner: {},
  }
  const tasks = [
    { id: 't-old', title: '旧任务', status: 'done', source: 'insight', insightId: 'wi:old' },
    { id: 't-bound', title: '显式绑定旧项', status: 'doing', source: 'insight', insightId: 'wi:bound', sessionId: 'session-bound' },
    { id: 't-progress', title: '进度任务', status: 'doing', source: 'agent', sessionId: 'ses_a' },
  ]
  const r = normalizeSessionOwnership(ledger, tasks, T)
  assert.equal(r.ledger.schemaVersion, 2)
  const old = r.ledger.items.find((x) => x.id === 'wi:old')
  assert.equal(old.legacy, true); assert.equal(old.frozen, true); assert.deepEqual(old.sessionKeys, []); assert.equal(old.origin, 'legacy')
  const bound = r.ledger.items.find((x) => x.id === 'wi:bound')
  assert.equal(bound.legacy, false); assert.equal(bound.frozen, false); assert.deepEqual(bound.sessionKeys, ['dsh:session-bound']); assert.deepEqual(bound.sessionIds, ['session-bound'])
  assert.equal(r.ledger.sessionOwner['dsh:session-bound'], 'wi:bound')
  const prog = r.ledger.items.find((x) => x.id === 'wi:sess-a')
  assert.deepEqual(prog.sessionKeys, ['opencode:ses_a']); assert.equal(prog.frozen, false); assert.equal(r.ledger.sessionOwner['opencode:ses_a'], 'wi:sess-a')
  // 旧任务本身不被改动
  assert.equal(tasks[0].status, 'done'); assert.equal(tasks[0].insightId, 'wi:old')
  // 幂等
  const r2 = normalizeSessionOwnership(r.ledger, tasks, T + 1000)
  assert.equal(r2.changed, false); assert.equal(JSON.stringify(r2.ledger.items), JSON.stringify(r.ledger.items))
  // 显式任务回填暂停/归档时冻结（已有会话键的既有项）
  const doneTask = tasks.map((t) => t.id === 't-bound' ? { ...t, status: 'done' } : t)
  const r3 = normalizeSessionOwnership(r.ledger, doneTask, T + 2000)
  assert.equal(r3.ledger.items.find((x) => x.id === 'wi:bound').frozen, true, 'bound item with done task frozen for auto updates')
  // 任务辅助
  assert.deepEqual(taskSessionKeys(tasks[1], r.ledger.sessionMeta).sort(), ['dsh:session-bound'])
  assert.equal(findTaskForItem(r.ledger.items.find((x) => x.id === 'wi:sess-a'), tasks)?.id, 't-progress')
})

await ok('mergeSessionScopedItems：同目录新会话各自成项，legacy 旧项完全不变；合法并入活跃项才合并，借 legacy/frozen id 被拒', async () => {
  const s1 = mkS('session-resume', { title: '简历内容更新与投递准备' })
  const s2 = mkS('session-ppt', { title: '项目进度汇报PPT修订' })
  const s3 = mkS('session-go2', { title: 'go2 修复' })
  const s4 = mkS('ses_proj', { agent: 'opencode', cwd: 'D:/projA', title: '项目A后续' })
  const cache = cacheOf([
    [s1, { state: 'continue', doing: '按七项改简历', result: '六份新版已生成', nextStep: '投递' }],
    [s2, { state: 'done', doing: 'PPT 已修订', result: '完成' }],
    [s3, { state: 'waiting', doing: 'go2 修复', nextStep: '等验证' }],
    [s4, { state: 'continue', doing: '项目A继续打磨' }],
  ])
  const prev = [
    { id: 'wi:old', title: '旧大项', summary: '旧摘要', status: 'continue', groups: ['dsh::D:/DSH Workspace'], legacy: true, frozen: true, origin: 'legacy', sessionKeys: [], sessionCount: 13, samples: ['旧进展'], nextSteps: [] },
    { id: 'wi:active', title: '项目A持续优化', summary: '项目A', status: 'continue', groups: ['opencode::D:/projA'], legacy: false, frozen: false, origin: 'insight', sessionKeys: ['opencode:ses_old'], sessionIds: ['ses_old'], sessionCount: 1, samples: ['旧A'], nextSteps: [] },
    { id: 'wi:frozen', title: '已交付冻结项', summary: '冻结', status: 'done', groups: ['dsh::D:/DSH'], legacy: false, frozen: true, origin: 'insight', sessionKeys: ['opencode:ses_frozen'], sessionIds: ['ses_frozen'], sessionCount: 1, samples: ['冻结样本'], nextSteps: [] },
  ]
  const oldBefore = clone(prev[0]), frozenBefore = clone(prev[2])
  const llm = fakeLlm((prompt) => {
    assert.ok(prompt.includes('会话级归并助手'))
    return [
      { sessionKeys: [s1.key], title: '简历更新与投递', summary: '改好六份简历', status: 'continue', mergeIntoItemId: 'wi:old', reason: '想塞进旧项' },
      { sessionKeys: [s2.key], title: 'PPT 修订', summary: 'PPT 已完成', status: 'done' },
      { sessionKeys: [s3.key], title: 'go2 修复', summary: '等验证', status: 'waiting', mergeIntoItemId: 'wi:frozen', reason: '想塞进冻结项' },
      { sessionKeys: [s4.key], title: '项目A新进展', summary: '项目A继续', status: 'continue', mergeIntoItemId: 'wi:active', reason: '同一项目A' },
    ].map((x) => JSON.stringify(x)).join('\n')
  })
  const sessions = [s1, s2, s3, s4]
  const r = await mergeSessionScopedItems({ prevItems: prev, sessions, cache, changedKeys: new Set(sessions.map((s) => s.key)), tasks: [], llm, now: T })
  const old = r.items.find((x) => x.id === 'wi:old')
  assert.deepEqual(semantic(old), semantic(oldBefore), 'legacy 旧项语义字段一个字都不能被改（含拒绝借用 id 后的新项）')
  assert.deepEqual(semantic(r.items.find((x) => x.id === 'wi:frozen')), semantic(frozenBefore))
  const active = r.items.find((x) => x.id === 'wi:active')
  assert.ok(active.sessionKeys.includes(s4.key) && active.sessionKeys.includes('opencode:ses_old'))
  assert.ok(active.samples.includes('项目A继续打磨'))
  const byKey = (k) => r.items.find((x) => (x.sessionKeys || []).includes(k))
  const a = byKey(s1.key), b = byKey(s2.key), c = byKey(s3.key)
  assert.ok(a && b && c && new Set([a.id, b.id, c.id]).size === 3, '同 cwd 简历/PPT/go2 必须是三个独立项')
  assert.ok(a.id.startsWith('wi:sc-') && a.title.includes('简历'))
  assert.equal(b.status, 'done'); assert.equal(c.status, 'waiting')
  assert.equal(a.sessionCount, 1); assert.ok(!a.groups.includes('legacy'))
  assert.equal(r.stats.created, 3); assert.equal(r.stats.mergedIntoExisting, 1); assert.ok(r.stats.rejected >= 2)
  // 再跑一遍：全部有归属，不应再调 LLM、不重复建项；旧项/新项保持稳定
  const llm2 = fakeLlm(new Error('must not call LLM when no unowned sessions'))
  const r2 = await mergeSessionScopedItems({ prevItems: r.items, sessions, cache, changedKeys: new Set(sessions.map((s) => s.key)), tasks: [], llm: llm2, now: T + 1000 })
  assert.equal(llm2.calls, 0); assert.equal(r2.items.length, r.items.length); assert.equal(r2.stats.created, 0)
  assert.equal(r2.items.find((x) => x.id === 'wi:old').title, '旧大项')
  // 影子 diff：能看到创建了什么，且不写回
  const diff = diffSessionScopedShadow(prev, r.items)
  assert.equal(diff.created.length, 3); assert.equal(diff.legacyPreserved, 1)
})

await ok('mergeSessionScopedItems：LLM 失败/漏项/重复键/未知键 → 每会话单独成项，绝不按 cwd 合并；已归属活跃项只刷自己的摘要', async () => {
  const s1 = mkS('s1', { title: '主题一' }), s2 = mkS('s2', { title: '主题二' })
  const cache = cacheOf([[s1, { state: 'continue', doing: '做一' }], [s2, { state: 'done', doing: '做完二', result: '二结果' }]])
  const prev = [{ id: 'wi:legacy', title: '旧', status: 'done', legacy: true, frozen: true, origin: 'legacy', sessionKeys: [], groups: ['dsh::D:/DSH Workspace'] }]
  for (const out of [new Error('429 quota'), '', 'not json', '[{"sessionKeys":["dsh:s1","dsh:unknown"],"title":"一"}]']) {
    const r = await mergeSessionScopedItems({ prevItems: prev, sessions: [s1, s2], cache, changedKeys: new Set([s1.key, s2.key]), llm: fakeLlm(out), now: T })
    const freshItems = r.items.filter((x) => !x.legacy)
    assert.equal(freshItems.length, 2, '每个未归属会话单独成项')
    assert.deepEqual(freshItems.map((x) => x.sessionKeys.length).sort(), [1, 1])
    assert.equal(r.stats.fallbackSingletons >= 1 || r.stats.llmError !== '', true)
    assert.equal(r.items.find((x) => x.id === 'wi:legacy').title, '旧')
  }
  // 已归属活跃项刷新：只刷自己会话字段（不调 LLM），冻结项不动
  const p1 = mkS('sess_p1', { agent: 'opencode', cwd: 'D:/p' })
  const cache2 = cacheOf([[p1, { state: 'continue', doing: '推进到第三阶段', nextStep: '等测试结果' }]])
  const items = [
    { id: 'wi:active', title: '原题', summary: '原摘要', status: 'waiting', samples: ['旧进展'], nextSteps: ['旧下一步'], sessionKeys: [p1.key], sessionIds: [p1.id], sessionCount: 1, legacy: false, frozen: false, origin: 'insight', agents: ['opencode'] },
    { id: 'wi:frozen', title: '冻结题', summary: '冻结', status: 'done', samples: ['冻'], nextSteps: [], sessionKeys: [mkS('f1').key], sessionIds: ['f1'], sessionCount: 1, legacy: false, frozen: true, origin: 'insight' },
  ]
  const llm = fakeLlm(new Error('no LLM for bound items'))
  const r = await mergeSessionScopedItems({ prevItems: items, sessions: [p1, mkS('f1')], cache: cache2, changedKeys: new Set([p1.key, mkS('f1').key]), llm, now: T + 5000 })
  assert.equal(llm.calls, 0)
  const act = r.items.find((x) => x.id === 'wi:active')
  assert.equal(act.title, '原题'); assert.deepEqual(act.sessionKeys, [p1.key]); assert.equal(act.status, 'continue')
  assert.ok(act.samples.includes('推进到第三阶段')); assert.equal(act.nextSteps[0], '等测试结果'); assert.equal(r.stats.boundRefreshed, 1)
  const fr = r.items.find((x) => x.id === 'wi:frozen')
  assert.deepEqual(fr.samples, ['冻']); assert.equal(fr.status, 'done')
})

// ── finalizeInsight 集成（隔离 DSH_HOME，不读真实用户数据）────────────────────
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-session-merge-'))
const HOME = path.join(ROOT, 'dsh-home')
const DSH_ROOT = path.join(HOME, 'sessions')
fs.mkdirSync(path.join(DSH_ROOT, '--fixture--', 'session-new'), { recursive: true })
fs.mkdirSync(path.join(HOME, 'storages'), { recursive: true })
fs.writeFileSync(path.join(HOME, 'storages', 'workspace.json'), JSON.stringify({ global: { archivedSessionIds: [] } }))
const NEW_SID = 'session-new'
const logLines = [
  { type: 'session', id: NEW_SID, cwd: 'D:/DSH Workspace', createdAt: T - 3600000, agentPreset: 'default' },
  { type: 'session/title', time: T - 3590000, data: { title: '新工作会话' } },
  { type: 'user/message', time: T - 3580000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我做新工作' }] } },
  { type: 'assistant/message', time: T - 3570000, data: { content: [{ type: 'text', text: '新工作已处理' }] } },
  { type: 'turn/end', time: T - 3500000, data: { turn: 1, reason: { kind: 'completed' } } },
].map((x) => JSON.stringify(x)).join('\n') + '\n'
fs.writeFileSync(path.join(DSH_ROOT, '--fixture--', 'session-new', 'session.v4.jsonl'), logLines)
const prevEnv = { DSH_HOME: process.env.DSH_HOME, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, LOCALAPPDATA: process.env.LOCALAPPDATA }
process.env.DSH_HOME = HOME; process.env.USERPROFILE = path.join(ROOT, 'home'); process.env.HOME = process.env.USERPROFILE; process.env.LOCALAPPDATA = path.join(ROOT, 'local')
fs.mkdirSync(process.env.USERPROFILE, { recursive: true }); fs.mkdirSync(process.env.LOCALAPPDATA, { recursive: true })

function freshSessionFromLog() {
  // 与 readDshSessions 产出字段一致
  return { key: `dsh:${NEW_SID}`, id: NEW_SID, agent: 'dsh', title: '新工作会话', cwd: 'D:/DSH Workspace', createdAt: T - 3600000, updatedAt: T - 3500000, userCount: 1, assistantCount: 1, eventCount: 5, outcome: 'done', turnEndKind: 'completed', lastTurnEndAt: T - 3500000, userTexts: ['帮我做新工作'], lastAssistant: '新工作已处理', stateHint: 'done', role: 'default', isSub: false }
}
function makeFinalizeStore(name, mode) {
  const store = createStore(path.join(ROOT, name))
  const s = store.loadSettings()
  s.enabled = true; s.onboardingDone = true; s.onboardingStage = 'ready'; s.channels.sessionId = 'owner-x'; s.channels.windowsToast = false
  s.llm = { ...s.llm, enabled: true, provider: 'fake', model: 'fake' }; s.insight = { sessionScopedMerge: mode }
  store.saveSettings(s); store.saveTasks([]); store.saveState({})
  const sNew = freshSessionFromLog()
  const prevItem = { id: 'wi:old-keep', title: '旧完成项', summary: '旧摘要', status: 'done', groups: ['dsh::D:/DSH Workspace'], samples: ['旧进展'], nextSteps: [] }
  const ledger = {
    generatedAt: T - 86400000, days: 7, lastScanAt: T - 7200000, items: [prevItem], sessionMeta: { 'dsh:old-session': { key: 'dsh:old-session', agent: 'dsh', id: 'old-session', title: '旧会话', cwd: 'D:/DSH Workspace', updatedAt: T - 8 * 86400000 } },
    sessions: { [sNew.key]: { fp: sessionFingerprint(sNew), state: 'done', doing: '新工作已完成', result: '新工作结果', nextStep: '', updatedAt: sNew.updatedAt } },
    resultsSeen: { 'dsh:session-old': '旧结果' }, pendingResults: [], newResults: [], habits: { habits: [] }, roster: { generatedAt: 0, agents: [] },
  }
  store.saveLedger(ledger)
  return { store, sNew }
}
const finalizeLlm = () => ({
  async complete(prompt) {
    if (String(prompt).includes('会话级归并助手')) return { text: JSON.stringify({ sessionKeys: [`dsh:${NEW_SID}`], title: '新工作会话项', summary: '新工作已完成', status: 'done', suggestion: '' }) }
    throw new Error('other LLM stages unavailable in fake')
  },
})

await ok('finalizeInsight 影子模式：可见 items 不变、不建新卡；只写 sessionScopedShadow 预览与审计', async () => {
  const { store } = makeFinalizeStore('store-shadow', 'shadow')
  const audits = []
  const beforeItems = clone(store.loadLedger().items)
  const next = await finalizeInsight({ llm: finalizeLlm(), settings: store.loadSettings(), store, now: T + 1000, audit: (e) => audits.push(e) })
  assert.equal(next.items.length, beforeItems.length)
  const business = (it) => ({ id: it.id, title: it.title, summary: it.summary, status: it.status, samples: it.samples || [], nextSteps: it.nextSteps || [], sessionKeys: it.sessionKeys || [], groups: it.groups || [] })
  assert.deepEqual(business(next.items[0]), business(beforeItems[0]), 'shadow must not change visible item content (only schema metadata migration)')
  assert.equal(next.schemaVersion, 2); assert.equal(next.items[0].legacy, true); assert.equal(next.items[0].frozen, true)
  assert.ok(next.sessionScopedShadow && next.sessionScopedShadow.previewItems.some((x) => x.id.startsWith('wi:sc-') && x.sessionKeys.includes(`dsh:${NEW_SID}`)))
  assert.equal(next.sessionScopedShadow.diff.created.length, 1)
  assert.equal(next.insightSessionMerge.mode, 'shadow')
  assert.ok(audits.some((a) => a.type === 'insight_session_scoped_shadow'))
  assert.equal(store.loadTasks().length, 0, 'shadow preview must not create cards')
})

await ok('finalizeInsight 开启模式：旧项冻结保留、未归属新会话建会话级新项（含 sessionKeys/owner），任务新卡 review 不自动 done', async () => {
  const { store } = makeFinalizeStore('store-on', 'on')
  const next = await finalizeInsight({ llm: finalizeLlm(), settings: store.loadSettings(), store, now: T + 2000, audit: () => {} })
  const old = next.items.find((x) => x.id === 'wi:old-keep')
  assert.equal(old.legacy, true); assert.equal(old.frozen, true); assert.equal(old.title, '旧完成项')
  const ni = next.items.find((x) => x.sessionKeys?.includes(`dsh:${NEW_SID}`))
  assert.ok(ni && ni.id.startsWith('wi:sc-')); assert.equal(ni.title, '新工作会话项'); assert.equal(ni.status, 'done'); assert.equal(ni.origin, 'insight')
  assert.equal(next.sessionOwner[`dsh:${NEW_SID}`], ni.id)
  const synced = syncTasksFromLedger(store.loadTasks(), next, T + 2000)
  const card = synced.tasks.find((t) => t.insightId === ni.id)
  assert.ok(card); assert.equal(card.status, 'review', 'nightly auto-created card from done item must be review, not done')
  assert.equal(card.sessionId, NEW_SID); assert.deepEqual(card.sessionKeys, [`dsh:${NEW_SID}`])
  assert.equal(synced.tasks.some((t) => t.insightId === 'wi:old-keep'), false, 'legacy old item should not auto-create a new task')
})

try {
  if (prevEnv.DSH_HOME === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevEnv.DSH_HOME
  if (prevEnv.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevEnv.USERPROFILE
  if (prevEnv.HOME === undefined) delete process.env.HOME; else process.env.HOME = prevEnv.HOME
  if (prevEnv.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = prevEnv.LOCALAPPDATA
  fs.rmSync(ROOT, { recursive: true, force: true })
} catch { /* ignore */ }
console.log(`\n${passed} session-merge checks passed`)
