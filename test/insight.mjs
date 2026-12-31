import './isolate-env.mjs'
// 行为洞察（v2）：读三个 agent 的会话（含子 agent），LLM 总结「在做什么工作」，
// 归并成工作项（继续推进 / 已完成 / 可归档），并提炼可变化的「用户习惯」。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { readDshSessions, readHermesSessions, readOpencodeSessions, readArchivedSessionKeys, groupSessions, groupKeyOf, summarizeSessions, mergeWorkItems, updateHabits, applyHabitUpdates, parseJsonObjects, sessionFingerprint, habitsBrief, rangeDays, syncTasksFromLedger, isTaskLikeHabit, isOwnerSession, rosterStats, buildRoster, buildHabitsInjection, buildAgentDirectory, insightJobRestartNeeded, freshInsightJobFor, insightSummaryLists, habitPrompt, rosterPrompt } from '../lib/insight.js'

let passed = 0
async function ok(name, fn) { try { await fn(); passed += 1; console.log('ok -', name) } catch (e) { console.error('FAIL -', name, '\n ', e.message); process.exitCode = 1 } }

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-insight-'))
const sd = path.join(root, 'ws1', 'session-test-1')
fs.mkdirSync(sd, { recursive: true })
const lines = [
  { type: 'session', id: 'session-test-1', cwd: 'D:\\proj', createdAt: 1000, agentPreset: 'cordis', delegationDepth: 1 },
  { type: 'session/title', data: { title: '测试会话' } },
  { type: 'user/message', data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: '系统注入' }] } },
  { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我修 bug' }] } },
  { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '修好了' }] } } },
]
fs.writeFileSync(path.join(sd, 'session.v4.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'))

await ok('readDshSessions reads user text, assistant reply, preset role and sub-agent flag', async () => {
  const got = readDshSessions({ root, days: 3650 })
  assert.equal(got.length, 1)
  assert.equal(got[0].title, '测试会话')
  assert.equal(got[0].userCount, 1)
  assert.equal(got[0].userTexts[0], '帮我修 bug')
  assert.equal(got[0].lastAssistant, '修好了')
  assert.equal(got[0].key, 'dsh:session-test-1')
  assert.equal(got[0].role, 'cordis')
  assert.equal(got[0].isSub, true)
})

await ok('archived sessions are excluded before reading and removed from old cached insight', async () => {
  const ar = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-archived-'))
  try {
    for (const name of ['session-active-1', 'session-archived-1']) {
      const d = path.join(ar, 'ws1', name); fs.mkdirSync(d, { recursive: true })
      const obj = [
        { type: 'session', id: name, cwd: 'D:\\proj', createdAt: 1000, agentPreset: 'dsh', delegationDepth: 0 },
        { type: 'session/title', data: { title: name } },
        { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '在' }] } } },
      ]
      fs.writeFileSync(path.join(d, 'session.v4.jsonl'), obj.map((l) => JSON.stringify(l)).join('\n'))
    }
    const wf = path.join(ar, 'workspace.json')
    fs.writeFileSync(wf, JSON.stringify({ global: { archivedSessionIds: ['session-archived-1'] } }))
    const got = readDshSessions({ root: ar, days: 3650, workspaceFile: wf })
    assert.deepEqual(got.map((s) => s.id), ['session-active-1'])
    const hdb = path.join(ar, 'hermes.db')
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(hdb)
    db.exec('create table sessions (id text, title text, display_name text, cwd text, started_at real, ended_at real, end_reason text, last_activity_at real, profile_name text, archived integer, auto_archived integer); create table messages (session_id text, content text, role text, timestamp real);')
    const now = Math.floor(Date.now() / 1000)
    const add = db.prepare('insert into sessions values (?,?,?,?,?,?,?,?,?,?,?)')
    add.run('h-active', 'active', null, 'D:\\x', now, null, null, now, 'default', 0, 0)
    add.run('h-arch', 'arch', null, 'D:\\x', now, null, null, now, 'default', 1, 0)
    add.run('h-auto', 'auto', null, 'D:\\x', now, null, null, now, 'default', 0, 1)
    add.run('h-ms', '毫秒时间戳', null, 'D:\\x', now, null, null, now, 'default', 0, 0)
    const addMsg = db.prepare("insert into messages values (?,?,'user',?)")
    for (const id of ['h-active', 'h-arch', 'h-auto']) addMsg.run(id, '在吗', now)
    addMsg.run('h-ms', '毫秒用户消息', (now + 10) * 1000)
    const addAssistant = db.prepare("insert into messages values (?,?,'assistant',?)")
    addAssistant.run('h-active', '完成', now + 5)
    addAssistant.run('h-ms', '毫秒助手', (now + 11) * 1000)
    db.close()
    const hs = await readHermesSessions({ dbPath: hdb, days: 3650 })
    assert.deepEqual(hs.map((s) => s.id).sort(), ['h-active', 'h-ms'])
    const hActive = hs.find((s) => s.id === 'h-active'); const hMs = hs.find((s) => s.id === 'h-ms')
    assert.equal(hActive.lastUserAt, now * 1000, 'Hermes lastUserAt derives from messages.timestamp seconds')
    assert.equal(hActive.lastAssistantAt, (now + 5) * 1000, 'Hermes lastAssistantAt derives from messages.timestamp seconds')
    assert.equal(hActive.lastAssistant, '完成')
    assert.equal(hMs.lastUserAt, (now + 10) * 1000, 'Hermes millisecond timestamps are not multiplied again')
    assert.equal(hMs.lastAssistantAt, (now + 11) * 1000)
    // DZG_HERMES_DB 覆盖：未显式传 dbPath 时也读指定临时库，避免 collectInsightSessions/测试误读真实用户数据库。
    const prevHenv = process.env.DZG_HERMES_DB
    try {
      process.env.DZG_HERMES_DB = hdb
      const viaEnv = await readHermesSessions({ days: 3650 })
      assert.deepEqual(viaEnv.map((s) => s.id).sort(), ['h-active', 'h-ms'], 'DZG_HERMES_DB override is honoured')
      process.env.DZG_HERMES_DB = path.join(ar, 'no-such-hermes.db')
      assert.deepEqual(await readHermesSessions({ days: 3650 }), [], 'missing DZG_HERMES_DB path yields no sessions')
    } finally { if (prevHenv === undefined) delete process.env.DZG_HERMES_DB; else process.env.DZG_HERMES_DB = prevHenv }
    const keys = await readArchivedSessionKeys({ dshWorkspaceFile: wf, hermesDb: hdb, opencodeDb: path.join(ar, 'missing.db') })
    assert.ok(keys.has('dsh:session-archived-1') && keys.has('hermes:h-arch') && keys.has('hermes:h-auto') && !keys.has('dsh:session-active-1'))
  } finally { fs.rmSync(ar, { recursive: true, force: true }) }
})

await ok('readOpencodeSessions derives lastUserAt/lastAssistantAt from message timestamps and honours DZG_OPENCODE_DB', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-oc-reader-'))
  const prev = process.env.DZG_OPENCODE_DB
  try {
    const dbPath = path.join(dir, 'opencode.db')
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec('create table session_v2 (id text, title text, directory text, time_created integer, time_updated integer, idle_outcome text, parent_id text, agent text, time_archived integer); create table session_message (session_id text, type text, data text, time_created integer); create table session_part (session_id text, type text, data text, time_created integer);')
    const base = Date.now() - 20000
    db.prepare('insert into session_v2 values (?,?,?,?,?,?,?,?,?)').run('oc-r', '会话', 'D:/x', base, base + 5000, 'succeeded', null, 'build', null)
    db.prepare('insert into session_message values (?,?,?,?)').run('oc-r', 'user', JSON.stringify({ text: '你好' }), base + 2000)
    db.prepare('insert into session_part values (?,?,?,?)').run('oc-r', 'text', JSON.stringify({ text: '回复' }), base + 2500)
    db.close()
    const got = await readOpencodeSessions({ dbPath, days: 7 })
    assert.equal(got.length, 1)
    assert.equal(got[0].lastUserAt, base + 2000, 'opencode lastUserAt from session_message.time_created')
    assert.equal(got[0].lastAssistantAt, base + 2500, 'opencode lastAssistantAt from session_part.time_created')
    assert.equal(got[0].lastUserText, '你好'); assert.equal(got[0].lastAssistant, '回复')
    process.env.DZG_OPENCODE_DB = dbPath
    const viaEnv = await readOpencodeSessions({ days: 7 })
    assert.equal(viaEnv.length, 1, 'DZG_OPENCODE_DB override is honoured')
  } finally {
    if (prev === undefined) delete process.env.DZG_OPENCODE_DB; else process.env.DZG_OPENCODE_DB = prev
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await ok('groupSessions collapses sessions by agent + cwd (one job, many sessions)', async () => {
  const sessions = [
    { key: 'a', agent: 'opencode', id: 'a', cwd: 'D:\\game', title: 't1', updatedAt: 3 },
    { key: 'b', agent: 'opencode', id: 'b', cwd: 'D:/game/', title: 't2', updatedAt: 2 },
    { key: 'c', agent: 'dsh', id: 'c', cwd: 'D:/game', title: 't3', updatedAt: 1 },
  ]
  const gs = groupSessions(sessions)
  assert.equal(gs.length, 2)
  assert.equal(gs.find((g) => g.agent === 'opencode').sessions.length, 2)
  assert.equal(groupKeyOf(sessions[0]), 'opencode::D:/game')
})

await ok('parseJsonObjects salvages truncated JSONL output', async () => {
  const text = '{"key":"a","doing":"x","result":"","state":"continue"}\n{"key":"b","doing":"y","resu'
  const v = parseJsonObjects(text)
  assert.equal(v.length, 1)
  assert.equal(v[0].key, 'a')
})

await ok('summarizeSessions parses JSONL, caches by fingerprint and handles agent-prefix-less keys', async () => {
  const sessions = [
    { key: 'opencode:ses_1', agent: 'opencode', id: 'ses_1', title: '游戏', cwd: 'D:/game', role: 'game-build', isSub: true, updatedAt: 10, userCount: 1, userTexts: ['做任务'], lastAssistant: '', stateHint: '' },
    { key: 'dsh:s2', agent: 'dsh', id: 's2', title: '杂项', cwd: 'D:/x', role: 'cordis', isSub: false, updatedAt: 20, userCount: 1, userTexts: ['查一下'], lastAssistant: '', stateHint: '' },
  ]
  const prompts = []
  const llm = { complete: async (prompt) => { prompts.push(prompt); return { text: '{"key":"ses_1","doing":"做游戏任务","result":"完成","state":"done","nextStep":"验收"}\n{"key":"dsh:s2","doing":"查资料","result":"","state":"continue","nextStep":"继续查"}' } } }
  const cache = {}
  const n = await summarizeSessions({ llm, sessions, cache })
  assert.equal(n, 2)
  assert.equal(cache['opencode:ses_1'].state, 'done')
  assert.equal(cache['dsh:s2'].state, 'continue')
  assert.equal(cache['opencode:ses_1'].nextStep, '验收')
  assert.ok(prompts[0].includes('子 agent'))
  assert.ok(prompts[0].includes('【说人话 · 写进界面的字也必须遵守】'), 'summary prompt carries plain UI-field guide')
  assert.ok(prompts[0].includes('别堆日志/代码名'), 'summary schema asks plain doing/result')
  assert.equal(sessionFingerprint(sessions[0]).length, 12)
  assert.equal(rangeDays('all'), 365)
})

await ok('mergeWorkItems merges groups into work items with continue/done and archiveReady', async () => {
  const sessions = [
    { key: 'opencode:1', agent: 'opencode', id: '1', title: '游戏画面', cwd: 'D:/game', role: 'game-build', updatedAt: 100, createdAt: 1, userCount: 2, userTexts: ['把画面做好'], lastAssistant: '做完了', stateHint: '' },
    { key: 'hermes:2', agent: 'hermes', id: '2', title: '游戏画面继续', cwd: 'D:/game', role: 'default', updatedAt: 200, createdAt: 2, userCount: 1, userTexts: ['继续优化'], lastAssistant: '还在改', stateHint: '' },
    { key: 'dsh:3', agent: 'dsh', id: '3', title: '小说转剧集', cwd: 'D:/novel', role: 'cordis', updatedAt: 150, createdAt: 3, userCount: 1, userTexts: ['用 H3 做剧集'], lastAssistant: '完成第一集', stateHint: '' },
  ]
  const cache = {
    'opencode:1': { state: 'done', doing: '做画面', nextStep: '验收' },
    'hermes:2': { state: 'continue', doing: '继续优化画面', nextStep: '优化' },
    'dsh:3': { state: 'done', doing: '做剧集', nextStep: '' },
  }
  const groups = groupSessions(sessions)
  const llm = { complete: async () => ({ text: '[{"title":"游戏画面打磨","summary":"在做游戏画面","status":"continue","suggestion":"继续","groups":["opencode::D:/game","hermes::D:/game"]},{"title":"小说转剧集","summary":"把小说转剧集","status":"done","suggestion":"","groups":["dsh::D:/novel"]}]' }) }
  let mergePromptSeen = ''
  const origMergeComplete = llm.complete
  llm.complete = async (prompt) => { mergePromptSeen = prompt; return origMergeComplete(prompt) }
  const items = await mergeWorkItems({ llm, groups, cache, now: 1000 })
  assert.ok(mergePromptSeen.includes('【说人话 · 写进界面的字也必须遵守】') && mergePromptSeen.includes('大白话'), 'merge prompt carries plain UI-field guide')
  assert.equal(items.length, 2)
  const game = items.find((x) => x.title === '游戏画面打磨')
  assert.equal(game.sessionCount, 2)
  assert.deepEqual([...game.agents].sort(), ['hermes', 'opencode'])
  assert.equal(game.status, 'continue')
  assert.equal(game.archiveReady, false)
  const novel = items.find((x) => x.title === '小说转剧集')
  assert.equal(novel.status, 'done')
  assert.equal(novel.archiveReady, true)
})

await ok('applyHabitUpdates can add, update and retire habits (habits can change)', async () => {
  const prev = { updatedAt: 1, habits: [
    { id: 'h:old', kind: 'agent-role', statement: '用 opencode 做编程', evidence: 'x', confidence: 'high', firstSeen: 1, lastSeen: 1, status: 'active' },
    { id: 'h:gone', kind: 'workflow', statement: '用 Hermes 做视频', evidence: 'y', confidence: 'medium', firstSeen: 1, lastSeen: 1, status: 'active' },
  ], history: [] }
  const next = applyHabitUpdates(prev, [
    { id: 'h:old', kind: 'agent-role', statement: '改用 DSH 做编程', evidence: '用户明说要改', confidence: 'high' },
    { kind: 'subagent-role', statement: 'game-build 子 agent 负责执行开发', evidence: '117 个会话', confidence: 'high' },
    { id: 'h:gone', remove: true },
  ], 2000)
  const active = next.habits.filter((h) => h.status === 'active')
  assert.equal(active.length, 2)
  assert.equal(next.habits.find((h) => h.id === 'h:old').statement, '改用 DSH 做编程')
  assert.equal(next.habits.find((h) => h.id === 'h:gone').status, 'retired')
  assert.ok(next.history.some((x) => x.action === 'update') && next.history.some((x) => x.action === 'retire') && next.history.some((x) => x.action === 'add'))
  assert.equal(next.history.find((x) => x.action === 'update' && x.id === 'h:old').statement, '用 opencode 做编程', 'update history keeps pre-change wording for audit')
})

await ok('updateHabits feeds previous habits to the LLM and saves the result', async () => {
  const store = createStore(fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-insight-store-')))
  const prev = { updatedAt: 1, habits: [{ id: 'h:a', kind: 'agent-role', statement: '用 opencode 做编程', evidence: '', confidence: 'high', firstSeen: 1, lastSeen: 1, status: 'active' }], history: [] }
  let prompt = ''
  const llm = { complete: async (p) => { prompt = p; return { text: '{"id":"h:a","kind":"agent-role","statement":"用 opencode 做编程和游戏","evidence":"持续","confidence":"high"}\n{"kind":"workflow","statement":"编程习惯：新建项目→项目里新会话","evidence":"多个项目","confidence":"medium"}' } } }
  const next = await updateHabits({ llm, prev, sessions: [{ key: 'a', agent: 'opencode', role: 'game-build', cwd: 'D:/game', userTexts: ['继续'] }], cache: { a: { doing: '写代码' } }, identities: { opencodeAgents: { 'game-build': '执行开发' } }, now: 5 })
  assert.ok(prompt.includes('用 opencode 做编程'))
  assert.ok(prompt.includes('game-build=执行开发'))
  assert.equal(next.habits.filter((h) => h.status !== 'retired').length, 2)
  store.saveHabits(next)
  assert.equal(store.loadHabits().habits.length, 2)
  assert.ok(habitsBrief(next).includes('编程习惯'))
})

await ok('store persists ledger and habits', async () => {
  const store = createStore(fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-insight-store-')))
  assert.equal(store.loadLedger().items.length, 0)
  store.saveLedger({ generatedAt: 5, items: [{ id: 'wi:1', title: 'x', status: 'continue' }], sessions: {} })
  assert.equal(store.loadLedger().items[0].title, 'x')
  assert.equal(store.loadHabits().habits.length, 0)
})

await ok('syncTasksFromLedger upserts insight tasks (continue→doing, done→review, never auto-done), keeps old tasks, leaves manual tasks', async () => {
  const ledger = { items: [
    { id: 'wi:aaa', title: '做游戏', status: 'continue', summary: '摘要', suggestion: '继续', nextSteps: ['下一步'], agents: ['opencode'], roles: ['game-build'], sessionCount: 3 },
    { id: 'wi:bbb', title: '做完了', status: 'done', summary: '完成', agents: ['dsh'], roles: [], sessionCount: 1 },
  ] }
  const r1 = syncTasksFromLedger([{ id: 'task-user', title: '手动任务', status: 'todo' }], ledger, 1000)
  assert.equal(r1.tasks.length, 3)
  const a = r1.tasks.find((t) => t.insightId === 'wi:aaa')
  assert.equal(a.status, 'doing')
  assert.equal(a.nextStep, '下一步')
  assert.equal(a.source, 'insight')
  assert.equal(a.agent, 'opencode · game-build')
  // 新建任务补齐元数据基线：状态变更时间、摘要实况与最近活动，避免新卡缺字段/被当作停滞。
  assert.equal(a.statusChangedAt, 1000)
  assert.equal(a.observedAt, 1000); assert.equal(a.observedState, 'continue'); assert.equal(a.observedResult, '摘要')
  assert.equal(a.observedNextStep, '下一步'); assert.equal(a.progressNote, '摘要'); assert.equal(a.progressAt, 1000); assert.equal(a.latestActivityAt, 1000)
  assert.equal(a.observedUserSig, '')
  assert.equal(r1.tasks.find((t) => t.insightId === 'wi:bbb').status, 'review')
  assert.equal(r1.tasks.find((t) => t.id === 'task-user').status, 'todo')
  // 状态/下一步归大总管·老板权威：已有任务不再被洞察 LLM 的 status/nextStep 覆盖（老板 2026-12-24）
  const ledger2 = { items: [{ ...ledger.items[0], status: 'done', nextSteps: ['LLM 新下一步'] }] }
  const r2 = syncTasksFromLedger(r1.tasks, ledger2, 2000)
  assert.equal(r2.tasks.filter((t) => t.insightId === 'wi:aaa').length, 1)
  assert.equal(r2.tasks.find((t) => t.insightId === 'wi:aaa').status, 'doing') // 不被洞察的 done 覆盖
  assert.equal(r2.tasks.find((t) => t.insightId === 'wi:aaa').nextStep, '下一步')
  const pausedTasks = r1.tasks.map((t) => t.insightId === 'wi:aaa' ? { ...t, status: 'paused', resumeWhen: '等朋友复测' } : t)
  const rp = syncTasksFromLedger(pausedTasks, ledger2, 2500)
  assert.equal(rp.tasks.find((t) => t.insightId === 'wi:aaa').status, 'paused') // 暂停不被翻回
  assert.equal(rp.tasks.find((t) => t.insightId === 'wi:aaa').resumeWhen, '等朋友复测')
  // waiting 只用于新任务初始状态；不在台账里的旧 insight 任务不再被删除（历史/人工改过的卡都保留）
  const ledger3 = { items: [{ ...ledger.items[0], id: 'wi:ccc', title: '等待任务', status: 'waiting' }] }
  const r3 = syncTasksFromLedger(r2.tasks, ledger3, 3000)
  assert.equal(r3.tasks.filter((t) => t.source === 'insight').length, 3)
  assert.equal(r3.tasks.find((t) => t.insightId === 'wi:ccc').status, 'waiting')
  assert.ok(r3.tasks.find((t) => t.insightId === 'wi:aaa'), 'old insight task kept')
  assert.ok(r3.tasks.find((t) => t.insightId === 'wi:bbb'), 'old done/review task kept')
  assert.ok(r3.tasks.find((t) => t.id === 'task-user'))
})

await ok('syncTasksFromLedger reuses a task already linked by sessionId/sessionKeys, writes session keys, and never overrides manual fields', async () => {
  const ledger = { sessionMeta: { 'dsh:session-new': { id: 'session-new', agent: 'dsh', title: '新会话' } }, items: [
    { id: 'wi:sc-1', title: '自动新项', summary: '摘要', status: 'continue', nextSteps: ['下一步'], agents: ['dsh'], sessionKeys: ['dsh:session-new'], sessionIds: ['session-new'] },
    { id: 'wi:sc-2', title: '新孤立项', summary: '摘要2', status: 'done', agents: ['dsh'], sessionKeys: ['dsh:session-solo'], sessionIds: ['session-solo'] },
  ] }
  const tasks = [
    { id: 'task-agent-1', title: '大总管手写标题', status: 'waiting', nextStep: '等老板决定', notes: '人工备注', source: 'agent', sessionId: 'session-new', updatedAt: 10 },
    { id: 'task-old-done', title: '旧已完成', status: 'done', source: 'insight', insightId: 'wi:old', updatedAt: 10 },
  ]
  const r = syncTasksFromLedger(tasks, ledger, 5000)
  const bound = r.tasks.find((t) => t.id === 'task-agent-1')
  assert.equal(bound.insightId, 'wi:sc-1'); assert.equal(bound.title, '大总管手写标题'); assert.equal(bound.status, 'waiting'); assert.equal(bound.nextStep, '等老板决定'); assert.equal(bound.notes, '人工备注')
  assert.deepEqual(bound.sessionKeys, ['dsh:session-new']); assert.deepEqual(bound.sessionIds, ['session-new'])
  assert.equal(r.tasks.filter((t) => t.insightId === 'wi:sc-1').length, 1, 'must not create a duplicate card for a linked session')
  const created = r.tasks.find((t) => t.insightId === 'wi:sc-2')
  assert.ok(created); assert.equal(created.status, 'review', 'new card for done item is review, never auto-done')
  assert.equal(created.sessionId, 'session-solo'); assert.deepEqual(created.sessionKeys, ['dsh:session-solo'])
  assert.equal(r.tasks.find((t) => t.id === 'task-old-done').status, 'done', 'old task not in items must stay untouched')
})

await ok('syncTasksFromLedger preserves manual notes/title/agent and only syncs untouched derived values', async () => {
  const ledger = { items: [{ id: 'wi:keep', title: '新版工作项标题', status: 'continue', summary: '新版摘要', agents: ['hermes'], roles: [], nextSteps: ['新下一步'] }] }
  const base = [{ id: 'task-keep', title: '旧派生标题', status: 'doing', source: 'insight', insightId: 'wi:keep', agent: 'opencode · game-build', notes: '人工备注 + 采纳建议新参考XYZ', insightTitle: '旧派生标题', insightAgent: 'opencode · game-build', createdAt: 1, updatedAt: 1 }]
  const r = syncTasksFromLedger(base, ledger, 5000)
  const t = r.tasks[0]
  assert.equal(t.title, '新版工作项标题', 'untouched derived title follows ledger')
  assert.equal(t.agent, 'hermes', 'untouched derived agent follows ledger')
  assert.equal(t.notes, '人工备注 + 采纳建议新参考XYZ', 'task notes are never overwritten by insight summary')
  assert.equal(t.insightTitle, '新版工作项标题'); assert.equal(t.insightAgent, 'hermes')

  const manual = [{ ...base[0], title: '老板手工改的标题', agent: 'dsh', notes: '手工备注', insightTitle: '旧派生标题', insightAgent: 'opencode · game-build' }]
  const r2 = syncTasksFromLedger(manual, ledger, 6000)
  assert.equal(r2.tasks[0].title, '老板手工改的标题', 'manually edited title is preserved')
  assert.equal(r2.tasks[0].agent, 'dsh', 'manually edited agent is preserved')
  assert.equal(r2.tasks[0].notes, '手工备注')

  // 旧任务没有派生基线：首次同步把已有值视为人工权威，不用 LLM 摘要覆盖 notes
  const legacy = [{ id: 'task-legacy', title: '旧标题', status: 'doing', source: 'insight', insightId: 'wi:keep', agent: 'opencode', notes: '旧手工备注' }]
  const r3 = syncTasksFromLedger(legacy, ledger, 7000)
  assert.equal(r3.tasks[0].title, '旧标题'); assert.equal(r3.tasks[0].agent, 'opencode'); assert.equal(r3.tasks[0].notes, '旧手工备注')
  assert.equal(r3.tasks[0].insightTitle, '新版工作项标题'); assert.equal(r3.tasks[0].insightAgent, 'hermes')
})

await ok('insightJobRestartNeeded detects range changes and restart marks; fresh job resets queue', () => {
  assert.equal(insightJobRestartNeeded({ status: 'running', days: 7 }, 7), false)
  assert.equal(insightJobRestartNeeded({ status: 'running', days: 7 }, 14), true)
  assert.equal(insightJobRestartNeeded({ status: 'running', days: 7, restartDays: 7 }, 7), true)
  const j = freshInsightJobFor([{ key: 'a' }, { key: 'b' }], 14, 123)
  assert.equal(j.days, 14); assert.equal(j.total, 2); assert.equal(j.done, 0); assert.deepEqual(j.queue, ['a', 'b']); assert.equal(j.startedAt, 123)
})

await ok('insightSummaryLists excludes archived tasks and their ledger items from summary buckets', () => {
  const items = [
    { id: 'wi:arch-done', title: '已归档完成项', status: 'done' },
    { id: 'wi:arch-active', title: '已归档仍doing项', status: 'continue' },
    { id: 'wi:linked-wait', title: '看板等待项', status: 'continue' },
    { id: 'wi:plain-done', title: '纯台账完成项', status: 'done' },
  ]
  const tasks = [
    { insightId: 'wi:arch-done', status: 'done', archived: true },
    { insightId: 'wi:arch-active', status: 'doing', archived: true },
    { insightId: 'wi:linked-wait', status: 'waiting' },
  ]
  const r = insightSummaryLists(items, tasks)
  assert.deepEqual(r.cont.map((x) => x.id), [], 'archived doing item excluded')
  assert.deepEqual(r.wait.map((x) => x.id), ['wi:linked-wait'])
  assert.deepEqual(r.done.map((x) => x.id), ['wi:plain-done'])
  assert.deepEqual(r.pausedList, [])
})

await ok('syncTasksFromLedger leaves archived insight tasks untouched and does not delete them when items disappear', () => {
  const archived = { id: 'task-archived-keep', title: '归档时的标题', status: 'done', source: 'insight', insightId: 'wi:archived-keep', agent: 'dsh', notes: '归档备注', archived: true, insightTitle: '归档时的标题', insightAgent: 'dsh', createdAt: 1, updatedAt: 1234 }
  const ledgerNew = { items: [{ id: 'wi:archived-keep', title: 'LLM 新标题', summary: 'LLM 新摘要', status: 'done', agents: ['hermes'], roles: [], nextSteps: [] }] }
  const r = syncTasksFromLedger([archived], ledgerNew, 9000)
  const t = r.tasks[0]
  assert.equal(t.title, '归档时的标题'); assert.equal(t.agent, 'dsh'); assert.equal(t.notes, '归档备注'); assert.equal(t.updatedAt, 1234)
  assert.equal(t.insightTitle, '归档时的标题'); assert.equal(t.insightAgent, 'dsh'); assert.equal(r.changed, 0)

  const ledgerGone = { items: [{ id: 'wi:other-new', title: '其他新工作项', summary: '新摘要', status: 'continue', agents: ['opencode'], roles: [], nextSteps: [] }] }
  const r2 = syncTasksFromLedger([archived], ledgerGone, 10000)
  assert.ok(r2.tasks.some((x) => x.id === 'task-archived-keep'), 'archived task kept even if ledger item disappeared')
  assert.equal(r2.tasks.find((x) => x.id === 'task-archived-keep').title, '归档时的标题')
})

await ok('isOwnerSession excludes 大总管 owner/notification sessions from insight', async () => {
  assert.equal(isOwnerSession({ agent: 'dsh', title: '大总管' }, ''), true)
  assert.equal(isOwnerSession({ agent: 'dsh', id: 'x', title: '其他' }, 'x'), true)
  assert.equal(isOwnerSession({ agent: 'dsh', id: 'y', title: '主动型贾维斯代理插件' }, 'x'), false)
})

await ok('roster: agents/subagents counts + habits injection text', async () => {
  const sessions = [
    { key: 'opencode:a', agent: 'opencode', role: 'game-build', isSub: true, cwd: 'D:/x/i-want-to-be-god', updatedAt: 5 },
    { key: 'opencode:b', agent: 'opencode', role: 'game-plan', isSub: true, cwd: 'D:/x/i-want-to-be-god', updatedAt: 6 },
    { key: 'dsh:c', agent: 'dsh', role: 'cordis', isSub: false, cwd: 'D:/DSH Workspace', updatedAt: 7 },
  ]
  const cache = { 'opencode:a': { doing: '写渲染器' }, 'dsh:c': { doing: '巡检' } }
  const stats = rosterStats(sessions, cache)
  assert.equal(stats.length, 2)
  const oc = stats.find((x) => x.id === 'opencode')
  assert.equal(oc.sessions, 2)
  assert.equal(oc.roles.size, 2)
  const roster = await buildRoster({ llm: null, sessions, cache, identities: { opencodeAgents: { 'trellis-check': '|', 'game-build': '按规划执行开发' } }, habits: null, now: 1000 })
  const ocR = roster.agents.find((x) => x.id === 'opencode')
  assert.ok(ocR.roles.some((r) => r.id === 'trellis-check' && r.sessions === 0))
  assert.ok(roster.agents.find((x) => x.id === 'opencode').roles.some((r) => r.id === 'game-build' && r.usedFor === '按规划执行开发'))
  const text = buildHabitsInjection({ roster }, { habits: [{ id: 'h1', kind: 'workflow', statement: '先问再动', status: 'active' }] })
  assert.ok(text.includes('用户习惯'))
  assert.ok(text.includes('先问再动'))
  assert.ok(!text.includes('【Agent 一览')) // 按需加载：不再常驻注入
  assert.ok(text.includes('dazongguan_dispatch action=agents'))
  // 按需的 Agent 一览 + 忙闲 + 派活规则 由 action=agents 返回
  const dir = buildAgentDirectory({ roster, sessionMeta: { 'opencode:a': { agent: 'opencode', updatedAt: Date.now() - 60000 } } }, [{ title: '联机服', status: 'doing', agent: 'opencode/general' }, { title: '旧任务', status: 'done', agent: 'hermes' }, { title: '查看：价格', status: 'doing', source: 'watch-check', agent: 'opencode' }], Date.now())
  assert.ok(dir.includes('【Agent 一览'))
  assert.ok(dir.includes('game-build'))
  assert.ok(dir.includes('【忙闲'))
  assert.ok(dir.includes('进行中：联机服'))
  assert.ok(!dir.includes('旧任务'))
  assert.ok(!dir.includes('查看：价格'), 'watch-check lightweight task not counted as busy/dispatch-owner task')
  assert.ok(dir.includes('【派活规则'))
  // 任务归口的 cwd 规范必须与 groupKeyOf 一致：尾斜杠、空目录都能找回原会话候选
  const dir2 = buildAgentDirectory({
    roster,
    items: [{ id: 'wi:g', groups: ['opencode::D:/x/proj'] }, { id: 'wi:n', groups: ['opencode::(no-cwd)'] }],
    sessionMeta: {
      'opencode:a': { agent: 'opencode', cwd: 'D:/x/proj/', title: '原会话甲', updatedAt: Date.now() },
      'opencode:b': { agent: 'opencode', cwd: '', title: '原会话乙', updatedAt: Date.now() },
    },
  }, [
    { id: 'task-o1', title: '归口测试1', status: 'doing', source: 'insight', agent: 'opencode/general', insightId: 'wi:g' },
    { id: 'task-o2', title: '归口测试2', status: 'waiting', source: 'insight', agent: 'opencode', insightId: 'wi:n' },
  ], Date.now())
  assert.ok(dir2.includes('原会话甲'), 'trailing-slash cwd group matches session candidate')
  assert.ok(dir2.includes('原会话乙'), 'empty cwd group matches (no-cwd) session candidate')
  // 任务显式绑定 sessionId 后，归口直接给绑定的原会话 id，不再靠同目录候选猜（减少同目录多会话回错会话）
  const dir2b = buildAgentDirectory({
    roster,
    items: [{ id: 'wi:g', groups: ['opencode::D:/x/proj'] }],
    sessionMeta: { 'opencode:a': { id: 'bound-session-1', agent: 'opencode', cwd: 'D:/x/proj/', title: '绑定的原会话', updatedAt: Date.now() } },
  }, [{ id: 'task-bound', title: '已绑定任务', status: 'doing', source: 'agent', agent: 'opencode/general', insightId: 'wi:g', sessionId: 'bound-session-1' }], Date.now())
  assert.ok(dir2b.includes('已绑定原会话：bound-session-1'))
  assert.ok(dir2b.includes('绑定的原会话'))
  const dirArchived = buildAgentDirectory({ roster, sessionMeta: {}, items: [] }, [
    { id: 't-active', title: '活动在跑任务', status: 'doing', agent: 'opencode' },
    { id: 't-archived-doing', title: '已归档在跑任务', status: 'doing', agent: 'opencode', archived: true },
    { id: 't-archived-wait', title: '已归档等待任务', status: 'waiting', agent: 'opencode', archived: true },
  ], Date.now())
  assert.ok(dirArchived.includes('活动在跑任务'), 'active task still shown as busy/owner task')
  assert.ok(!dirArchived.includes('已归档在跑任务') && !dirArchived.includes('已归档等待任务'), 'archived tasks excluded from busy and owner lists')
})

await ok('habits are long-term preferences, not task status (filter + LLM output drop + kind norm)', async () => {
  // 任务状态/进展类陈述必须判为非习惯
  assert.equal(isTaskLikeHabit('《我要成神》仍是老板投入最多的主项目，且投入在扩量，本轮新增第12神系'), true)
  assert.equal(isTaskLikeHabit('正在把大总管从被动接任务改为主动工作，目前已完成检查点'), true)
  assert.equal(isTaskLikeHabit('新增会话：刚完成 XX 修复并已上线'), true)
  assert.equal(isTaskLikeHabit('老板最近在忙《我要成神》开发'), true)
  // 否定/条件用法不能误伤（真实偏好）
  assert.equal(isTaskLikeHabit('习惯等 agent 已完成初稿后再自己审阅'), false)
  assert.equal(isTaskLikeHabit('对重复巡检、洞察与派活有省 token 意识：只增量处理新增/变化/活跃项；派活先核对旧记录、不重做已完成、只补遗漏。'), false)
  assert.equal(isTaskLikeHabit('派活前先核对已有记录，只补遗漏、不重做已完成项'), false)
  // 老板的固定偏好/分工/流程仍是习惯
  assert.equal(isTaskLikeHabit('偏好先给结论、短报告并尽量少确认'), false)
  assert.equal(isTaskLikeHabit('AI 硬件项目固定由 dsh 负责，不派给 opencode'), false)
  // updateHabits 落盘前兜底：work-content 与进展类被丢弃，只保留合法长期习惯；默认 kind 不能再落 work-content
  const prev = { updatedAt: 1, habits: [], history: [] }
  const llm = { complete: async () => ({ text: [
    JSON.stringify({ kind: 'work-content', statement: '《我要成神》仍是老板投入最多的主项目', evidence: '会话数', confidence: 'high' }),
    JSON.stringify({ kind: 'workflow', statement: '目前正在推进大总管检查点改造，已修复停止更新问题', evidence: '本轮会话', confidence: 'high' }),
    JSON.stringify({ kind: 'workflow', statement: '向 agent 下指令会限定只读、不回显凭据并尽量少确认', evidence: '多条只读要求', confidence: 'high' }),
    JSON.stringify({ statement: '习惯结论先行只给短报告', evidence: '老板多次纠正', confidence: 'high' }),
  ].join('\n') }) }
  const next = await updateHabits({ llm, prev, sessions: [{ key: 'a', agent: 'dsh', role: 'cordis', cwd: 'D:/x', userTexts: ['x'] }], cache: { a: { doing: 'x' } }, identities: {}, now: 10, incremental: true })
  const active = next.habits.filter((h) => h.status !== 'retired')
  assert.equal(active.length, 2)
  assert.ok(active.every((h) => isTaskLikeHabit(h.statement) === false))
  assert.ok(active.every((h) => ['agent-role', 'subagent-role', 'workflow', 'identity'].includes(h.kind))) // 不落 work-content
})

await ok('mergeWorkItems never emits duplicate ids when keeping old items + fallback/LLM reuse id/title', async () => {
  const mk = (key, cwd) => ({ key, agent: 'dsh', cwd, sessions: [{ key: key + ':s', agent: 'dsh', cwd, updatedAt: 10 }] })
  const gOld = mk('dsh::D:/old/hardware project', 'D:/old/hardware project')
  const gNew = mk('dsh::D:/hardware project', 'D:/hardware project')
  const cache = { 'dsh::D:/old/hardware project:s': { doing: '旧', state: 'continue' }, 'dsh::D:/hardware project:s': { doing: '新', state: 'continue' } }
  const prev = [{ id: 'wi:oldhw', title: 'hardware project', summary: '旧', status: 'continue', groups: [gOld.key] }]
  // 1) LLM down + 新分组 fallback 标题与保留旧项同名/同哈希：仍必须两个不同 id，旧 id 留在旧项
  const r1 = await mergeWorkItems({ llm: { complete: async () => { throw new Error('down') } }, groups: [gOld, gNew], cache, now: 1, prevItems: prev })
  assert.equal(r1.length, 2)
  assert.equal(new Set(r1.map((x) => x.id)).size, 2)
  const kept = r1.find((x) => (x.groups || []).includes(gOld.key))
  assert.equal(kept.id, 'wi:oldhw')
  assert.notEqual(r1.find((x) => (x.groups || []).includes(gNew.key)).id, 'wi:oldhw')

  // 2) LLM 给不相交的新分组复用旧 id：旧项保留旧 id，新项换新 id
  const llmReuse = { complete: async () => ({ text: JSON.stringify({ id: 'wi:oldhw', title: '另一件事', summary: '新事', status: 'continue', suggestion: '', groups: [gNew.key] }) }) }
  const r2 = await mergeWorkItems({ llm: llmReuse, groups: [gOld, gNew], cache, now: 2, prevItems: prev })
  assert.equal(r2.length, 2)
  assert.equal(new Set(r2.map((x) => x.id)).size, 2)
  assert.equal(r2.find((x) => (x.groups || []).includes(gOld.key)).id, 'wi:oldhw')

  // 3) LLM 用与旧项相同的标题但没有 id 且分组不相交：旧项保留旧 id，新项新 id
  const llmSameTitle = { complete: async () => ({ text: JSON.stringify({ title: 'hardware project', summary: '新标题同', status: 'continue', suggestion: '', groups: [gNew.key] }) }) }
  const r3 = await mergeWorkItems({ llm: llmSameTitle, groups: [gOld, gNew], cache, now: 3, prevItems: prev })
  assert.equal(r3.length, 2)
  assert.equal(new Set(r3.map((x) => x.id)).size, 2)
  assert.equal(r3.find((x) => (x.groups || []).includes(gOld.key)).id, 'wi:oldhw')
})

await ok('corrupt JSON backup is content-hash deduped (repeated reads do not create new files)', async () => {
  const dir = path.join(root, 'corrupt-bak')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'settings.json'), '{bad json 1')
  const s = createStore(dir)
  for (let i = 0; i < 3; i++) { s.loadSettings(); await new Promise((r) => setTimeout(r, 5)) }
  assert.equal(fs.readdirSync(dir).filter((x) => x.includes('.corrupt-')).length, 1)
  fs.writeFileSync(path.join(dir, 'settings.json'), '{bad json 2')
  s.loadSettings()
  assert.equal(fs.readdirSync(dir).filter((x) => x.includes('.corrupt-')).length, 2)
})

await ok('mergeWorkItems keeps old items when LLM throws or omits groups (no rebuild rename)', async () => {
  const g1 = { key: 'dsh::D:/hardware project', agent: 'dsh', cwd: 'D:/hardware project', sessions: [{ key: 'dsh:s1', agent: 'dsh', cwd: 'D:/hardware project', updatedAt: 10 }] }
  const g2 = { key: 'dsh::D:/C:/Users/tanso', agent: 'dsh', cwd: 'D:/C:/Users/tanso', sessions: [{ key: 'dsh:s2', agent: 'dsh', cwd: 'D:/C:/Users/tanso', updatedAt: 11 }] }
  const cache = { 'dsh:s1': { doing: '改硬件文档', result: '', state: 'continue', nextStep: '继续' }, 'dsh:s2': { doing: '写简报', result: '', state: 'continue', nextStep: '补摘要' } }
  const prev = [
    { id: 'wi:oldHW', title: 'AI 硬件项目接手与文档审核', summary: '旧摘要', status: 'continue', groups: [g1.key] },
    { id: 'wi:oldNews', title: 'AI 行业动态核实与简报', summary: '旧摘要2', status: 'continue', groups: [g2.key] },
  ]
  const bad = { complete: async () => { throw new Error('LLM down') } }
  const r1 = await mergeWorkItems({ llm: bad, groups: [g1, g2], cache, now: 1000, prevItems: prev })
  assert.equal(r1.length, 2)
  assert.ok(r1.some((x) => x.id === 'wi:oldHW' && x.title === 'AI 硬件项目接手与文档审核'))
  assert.ok(r1.some((x) => x.id === 'wi:oldNews' && x.title === 'AI 行业动态核实与简报'))
  assert.ok(!r1.some((x) => x.title === 'hardware project')) // 不再降级成目录名
  // 只返回第一个分组：第二个分组保留旧项，不被重建
  const partial = { complete: async () => ({ text: JSON.stringify({ id: 'wi:oldHW', title: 'AI 硬件项目接手与文档审核', summary: '新摘要', status: 'continue', suggestion: '', groups: [g1.key] }) }) }
  const r2 = await mergeWorkItems({ llm: partial, groups: [g1, g2], cache, now: 2000, prevItems: prev })
  assert.ok(r2.some((x) => x.id === 'wi:oldHW' && x.summary === '新摘要'))
  assert.ok(r2.some((x) => x.id === 'wi:oldNews' && x.title === 'AI 行业动态核实与简报'))
  assert.ok(!r2.some((x) => x.title === 'tanso'))
})

await ok('store.loadState keeps new/unknown state fields (stallRemindedAt, skippedCandidates)', async () => {
  const s2 = createStore(path.join(root, 'state-fields'))
  const st = s2.loadState()
  st.stallRemindedAt = 1798000000000
  st.skippedCandidates = { 'cand:x': 1798000000000 }
  st.futureField = 'keep-me'
  s2.saveState(st)
  const back = s2.loadState()
  assert.equal(back.stallRemindedAt, 1798000000000)
  assert.equal(back.skippedCandidates['cand:x'], 1798000000000)
  assert.equal(back.futureField, 'keep-me')
})

await ok('habit and roster field-generation prompts require plain boss-facing text', () => {
  const hp = habitPrompt({ prevHabits: { habits: [] }, sessions: [], cache: {}, identities: {}, now: 1, incremental: false })
  assert.ok(hp.includes('【说人话 · 写进界面的字也必须遵守】') && hp.includes('一句大白话的老板习惯'))
  const rp = rosterPrompt({ agents: [], habits: { habits: [] } })
  assert.ok(rp.includes('【说人话 · 写进界面的字也必须遵守】') && rp.includes('用老板一眼能懂的大白话'))
})

fs.rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} insight checks passed`)
