import './isolate-env.mjs'
// WorkBuddy 桌面只读接入 + Hermes 迁移路径回归（仅使用本轮创建的临时库/日志，不写真实用户数据）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createStore } from '../lib/store.js'
import {
  scanWorkbuddySessions, resolveHermesDbPath, resolveHermesSoulPath, resolveWorkbuddyPaths,
  extractVisibleText, redactSensitiveText, isWorkbuddyTestTitle, readWorkbuddyArchivedIds,
  readWorkbuddyAutomations, workbuddyAutomationLines, workbuddyAutomationSummary,
  WORKBUDDY_AGENT,
} from '../lib/workbuddy.js'
import { readHermesSessions, readArchivedSessionKeys, collectInsightSessions, readWorkbuddySessions } from '../lib/insight.js'
import { collectDiscoverySources, discoverSessionChanges } from '../lib/session-discovery.js'
import { runLiveEvidenceSync } from '../lib/progress.js'
import { planDispatchRoute, formatDispatchSessions } from '../lib/dispatch-route.js'
import { TOOL_HELP } from '../lib/tool-help.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok -', name) }
  catch (e) { console.error('FAIL -', name, '\n ', e?.stack || e); process.exitCode = 1 }
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-wb-test-'))
const NOW = new Date(2027, 0, 2, 15, 0, 0).getTime()
const MIN = 60000
const HOUR = 3600000
const DAY = 86400000

function put(db, table, row) {
  const cols = Object.keys(row)
  const sql = `insert into ${table} (${cols.join(',')}) values (${cols.map(() => '?').join(',')})`
  db.prepare(sql).run(...cols.map((c) => row[c]))
}
function patchRow(db, table, id, patch) {
  const cols = Object.keys(patch)
  db.prepare(`update ${table} set ${cols.map((c) => `${c}=?`).join(',')} where id=?`).run(...cols.map((c) => patch[c]), id)
}
function appendLines(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, lines.map((x) => typeof x === 'string' ? x : JSON.stringify(x)).join('\n') + '\n', 'utf8')
}
function msg(role, ts, content, extra = {}) { return { type: 'message', role, timestamp: ts, content, sessionId: 'fixture', ...extra } }
function userText(text) { return [{ type: 'input_text', text }] }
function assistantText(text) { return [{ type: 'output_text', text }] }

function makeWorkbuddyFixture(tag, now) {
  const dir = path.join(ROOT, tag)
  const dbPath = path.join(dir, 'workbuddy.db')
  const projectsRoot = path.join(dir, 'projects')
  const dirA = path.join(projectsRoot, 'proj-a')
  fs.mkdirSync(dirA, { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('create table sessions (id text primary key, status text, created_at integer, updated_at integer, last_activity_at integer, cwd text, title text, custom_title text, deleted_at integer, is_background_automation integer); create table automations (id text, name text, status text, next_run_at integer, last_run_at integer, rrule text, deleted_at integer)')
  const session = (row) => put(db, 'sessions', { cwd: 'D:/proj', title: '', custom_title: null, deleted_at: null, last_activity_at: row.updated_at ?? row.created_at, is_background_automation: 0, ...row })
  session({ id: 'real-1', status: 'working', created_at: now - HOUR, updated_at: now - 5 * MIN, title: '做一份真实报告' })
  session({ id: 'done-1', status: 'completed', created_at: now - 2 * HOUR, updated_at: now - 30 * MIN, title: '已完成的会话' })
  session({ id: 'fail-1', status: 'failed', created_at: now - 2 * HOUR, updated_at: now - 20 * MIN, title: '失败的会话' })
  session({ id: 'arch-1', status: 'archived', created_at: now - HOUR, updated_at: now - 10 * MIN, title: '归档会话' })
  session({ id: 'test-1', status: 'working', created_at: now - 10 * MIN, updated_at: now - 5 * MIN, title: 'VERIFY_WB050_LIVE_OK' })
  session({ id: 'auto-1', status: 'working', created_at: now - HOUR, updated_at: now - 10 * MIN, title: '定时提醒任务', is_background_automation: 1 })
  session({ id: 'del-1', status: 'working', created_at: now - HOUR, updated_at: now - 5 * MIN, title: '删除会话', deleted_at: now - 5 * MIN })
  session({ id: 'empty-1', status: 'working', created_at: now - HOUR, updated_at: now - 5 * MIN, title: '只有内部提示' })
  session({ id: 'nolog-1', status: 'working', created_at: now - HOUR, updated_at: now - 5 * MIN, title: '缺日志会话' })
  session({ id: 'old-1', status: 'completed', created_at: now - 20 * DAY, updated_at: now - 15 * DAY, title: '很久以前' })
  session({ id: 'notitle-1', status: 'working', created_at: now - HOUR, updated_at: now - 5 * MIN, title: '', custom_title: null })

  const log = (id) => path.join(dirA, id + '.jsonl')
  appendLines(log('real-1'), [
    msg('user', now - 10 * MIN, [{ type: 'system-reminder', text: '<system-reminder>内部提醒 secret</system-reminder>' }, { type: 'input_text', text: '<system-reminder>不要外泄</system-reminder>\n<user_query>帮我看下真实任务进展</user_query>' }]),
    { type: 'reasoning', timestamp: now - 9 * MIN, content: '内部推理不应出现' },
    { type: 'function_call', timestamp: now - 9 * MIN, name: 'demo', arguments: '{"api_key":"sk-function-secret-1234567890"}' },
    { type: 'function_call_result', timestamp: now - 8 * MIN, output: 'tool result secret' },
    msg('assistant', now - 7 * MIN, assistantText('正在处理真实任务')),
    msg('user', now - 6 * MIN, userText('请继续，api_key=sk-1234567890abcdefghijklmnop')),
    msg('assistant', now - 5 * MIN, [{ type: 'output_text', text: '已完成阶段一，token=abcd1234wxyz' }, { type: 'tool_use', text: '工具内部' }]),
    msg('assistant', now - 4 * MIN, [{ type: 'tool_use', text: '仅工具结果' }]),
    '{bad json line',
  ])
  appendLines(log('done-1'), [msg('user', now - 40 * MIN, userText('请整理资料')), msg('assistant', now - 30 * MIN, assistantText('已整理完毕'))])
  appendLines(log('fail-1'), [msg('user', now - 25 * MIN, userText('查询数据')), msg('assistant', now - 20 * MIN, assistantText('查询失败'))])
  appendLines(log('arch-1'), [msg('user', now - 10 * MIN, userText('归档前'))])
  appendLines(log('test-1'), [msg('user', now - 5 * MIN, userText('验证一下'))])
  appendLines(log('auto-1'), [msg('user', now - 10 * MIN, userText('每日提醒内容'))])
  appendLines(log('del-1'), [msg('user', now - 5 * MIN, userText('删除前'))])
  appendLines(log('empty-1'), [msg('user', now - 5 * MIN, [{ type: 'input_text', text: '<system-reminder>只有系统提醒</system-reminder>' }])])
  appendLines(log('old-1'), [msg('user', now - 15 * DAY, userText('旧会话')), msg('assistant', now - 15 * DAY + 1000, assistantText('旧回复'))])
  appendLines(log('notitle-1'), [msg('user', now - 5 * MIN, userText('无标题消息'))])

  put(db, 'automations', { id: 'a1', name: '晚间提醒', status: 'ACTIVE', next_run_at: now + 5 * HOUR, last_run_at: null, rrule: 'FREQ=DAILY', deleted_at: null })
  put(db, 'automations', { id: 'a2', name: '早间提醒', status: 'ACTIVE', next_run_at: now + 10 * HOUR, last_run_at: null, rrule: 'FREQ=DAILY', deleted_at: null })
  put(db, 'automations', { id: 'a3', name: '已暂停提醒', status: 'PAUSED', next_run_at: now + 2 * HOUR, last_run_at: null, rrule: 'FREQ=DAILY', deleted_at: null })
  put(db, 'automations', { id: 'a4', name: '已删除提醒', status: 'ACTIVE', next_run_at: now + 3 * HOUR, last_run_at: null, rrule: 'FREQ=DAILY', deleted_at: now })
  db.close()
  return { dir, dbPath, projectsRoot, log }
}

function makeHermesDb(file, nowSec) {
  const db = new DatabaseSync(file)
  db.exec('create table sessions (id text primary key, title text, display_name text, cwd text, started_at real, ended_at real, end_reason text, last_activity_at real, profile_name text, archived integer, auto_archived integer); create table messages (session_id text, role text, content text, timestamp real)')
  put(db, 'sessions', { id: 'h-act', title: '活跃会话', display_name: null, cwd: 'D:/h', started_at: nowSec - 60, ended_at: null, end_reason: null, last_activity_at: nowSec - 5, profile_name: 'default', archived: 0, auto_archived: 0 })
  put(db, 'sessions', { id: 'h-arch', title: '归档会话', display_name: null, cwd: 'D:/h', started_at: nowSec - 60, ended_at: null, end_reason: null, last_activity_at: nowSec - 5, profile_name: 'default', archived: 1, auto_archived: 0 })
  put(db, 'messages', { session_id: 'h-act', role: 'user', content: 'Hermes 问题', timestamp: nowSec - 30 })
  put(db, 'messages', { session_id: 'h-act', role: 'assistant', content: 'Hermes 回复', timestamp: nowSec - 20 })
  put(db, 'messages', { session_id: 'h-arch', role: 'user', content: '归档问题', timestamp: nowSec - 30 })
  db.close()
}

const fx = makeWorkbuddyFixture('main', NOW)
process.env.DZG_WORKBUDDY_DB = fx.dbPath
process.env.DZG_WORKBUDDY_PROJECTS = fx.projectsRoot

await ok('Hermes 路径：显式 > DZG_HERMES_DB > D:/hermes/state.db > 旧 LOCALAPPDATA 兼容，SOUL 随库同目录', () => {
  const hdir = path.join(ROOT, 'hermes-path')
  const migrated = path.join(hdir, 'migrated.db')
  const legacyRoot = path.join(hdir, 'legacyapp')
  const legacy = path.join(legacyRoot, 'hermes', 'state.db')
  fs.mkdirSync(path.join(legacyRoot, 'hermes'), { recursive: true })
  fs.writeFileSync(migrated, 'x')
  const env = { LOCALAPPDATA: legacyRoot, DZG_HERMES_DB: path.join(hdir, 'env.db') }
  assert.equal(resolveHermesDbPath({ dbPath: path.join(hdir, 'explicit.db'), env, migratedDbPath: migrated }), path.join(hdir, 'explicit.db'))
  assert.equal(resolveHermesDbPath({ env, migratedDbPath: migrated }), path.join(hdir, 'env.db'))
  assert.equal(resolveHermesDbPath({ env: { LOCALAPPDATA: legacyRoot }, migratedDbPath: migrated }), migrated)
  fs.unlinkSync(migrated)
  fs.writeFileSync(legacy, 'x')
  assert.equal(resolveHermesDbPath({ env: { LOCALAPPDATA: legacyRoot }, migratedDbPath: migrated }), legacy)
  fs.unlinkSync(legacy)
  assert.equal(resolveHermesDbPath({ env: { LOCALAPPDATA: legacyRoot }, migratedDbPath: migrated }), migrated)
  assert.equal(resolveHermesSoulPath({ env: {}, migratedDbPath: migrated }), path.join(path.dirname(migrated), 'SOUL.md'))
  assert.deepEqual(resolveWorkbuddyPaths({ env: { DZG_WORKBUDDY_DB: 'a.db', DZG_WORKBUDDY_PROJECTS: 'p' }, home: hdir }), { dbPath: 'a.db', projectsRoot: 'p' })
  assert.equal(resolveWorkbuddyPaths({ env: {}, home: hdir }).dbPath, path.join(hdir, '.workbuddy', 'workbuddy.db'))
})

await ok('Hermes 新路径可读、归档可读，WorkBuddy 归档/删除会话进入归档 key 集合', async () => {
  const hfile = path.join(ROOT, 'hermes', 'state.db')
  fs.mkdirSync(path.dirname(hfile), { recursive: true })
  makeHermesDb(hfile, Math.floor(NOW / 1000))
  const hs = await readHermesSessions({ dbPath: hfile, now: NOW, days: 3650 })
  assert.deepEqual(hs.map((s) => s.id), ['h-act'])
  assert.equal(hs[0].lastUserText, 'Hermes 问题')
  assert.equal(hs[0].lastAssistantText, 'Hermes 回复')
  const keys = await readArchivedSessionKeys({ dshWorkspaceFile: path.join(ROOT, 'no-ws.json'), opencodeDb: path.join(ROOT, 'no-oc.db'), hermesDb: hfile, workbuddyDb: fx.dbPath })
  assert.ok(keys.has('hermes:h-arch'))
  assert.ok(keys.has('workbuddy-desktop:arch-1') && keys.has('workbuddy-desktop:del-1'))
  assert.ok(!keys.has('workbuddy-desktop:real-1'))
})

await ok('可见文本过滤：去 system-reminder/内部标签、只取 user_query 与 assistant 输出、凭据脱敏、测试标题保守', () => {
  const u = extractVisibleText([{ type: 'system-reminder', text: '<system-reminder>内部</system-reminder>' }, { type: 'input_text', text: '<system-reminder>更长的内部提示</system-reminder>\n<user_query>我的真实问题</user_query>' }], 'user')
  assert.equal(u, '我的真实问题')
  assert.equal(extractVisibleText('<system-reminder>x</system-reminder>\n普通问题', 'user'), '普通问题')
  const a = extractVisibleText([{ type: 'reasoning', text: '思考' }, { type: 'tool_use', text: '工具参数' }, { type: 'output_text', text: '给老板的回复' }, { type: 'tool_result', text: '结果' }], 'assistant')
  assert.equal(a, '给老板的回复')
  const red = redactSensitiveText('Bearer abcdefgh12345678 sk-1234567890abcdefghijklm password=abcd1234 https://x.test/a?token=xyz123')
  assert.ok(!red.includes('abcdefgh12345678') && !red.includes('sk-1234567890') && !red.includes('abcd1234') && !red.includes('xyz123'))
  assert.ok(red.includes('[已隐藏]'))
  assert.equal(isWorkbuddyTestTitle('VERIFY_WB050_LIVE_OK'), true)
  assert.equal(isWorkbuddyTestTitle('Verify wb050 auto setting'), true)
  assert.equal(isWorkbuddyTestTitle('查询成都喆锐公司及老板情况'), false)
  assert.equal(isWorkbuddyTestTitle('做一份真实报告'), false)
})

await ok('WorkBuddy 只读扫描：状态/可见消息/脱敏/坏行容错，归档删除自动化测试空标题缺日志跳过', async () => {
  const r = await scanWorkbuddySessions({ days: 7, now: NOW, dbPath: fx.dbPath, projectsRoot: fx.projectsRoot })
  assert.equal(r.stats.error, '')
  assert.deepEqual(r.sessions.map((s) => s.id).sort(), ['done-1', 'fail-1', 'real-1'])
  const real = r.sessions.find((s) => s.id === 'real-1')
  assert.equal(real.stateHint, 'running'); assert.equal(real.outcome, '')
  assert.equal(real.title, '做一份真实报告')
  assert.equal(real.userCount, 2); assert.equal(real.assistantCount, 2); assert.equal(real.eventCount, 8)
  assert.deepEqual(real.userTexts, ['帮我看下真实任务进展', '请继续，api_key=[已隐藏]'])
  assert.equal(real.lastUserText, '请继续，api_key=[已隐藏]')
  assert.equal(real.lastAssistantText, '已完成阶段一，token=[已隐藏]')
  assert.equal(real.lastUserAt, NOW - 6 * MIN); assert.equal(real.lastAssistantAt, NOW - 5 * MIN); assert.equal(real.updatedAt, NOW - 5 * MIN)
  const done = r.sessions.find((s) => s.id === 'done-1'); const fail = r.sessions.find((s) => s.id === 'fail-1')
  assert.equal(done.outcome, 'done'); assert.equal(done.stateHint, 'done')
  assert.equal(fail.outcome, 'failed'); assert.equal(fail.stateHint, 'failed')
  assert.equal(r.stats.parseErrors, 1)
  assert.deepEqual(r.stats.skipped, { archived: 1, deleted: 1, automation: 1, test: 1, empty: 2, noLog: 1 })
  const dump = JSON.stringify(r.sessions)
  for (const secret of ['内部提醒 secret', '不要外泄', '内部推理不应出现', 'tool result secret', 'sk-1234567890abcdefghijklmnop', 'abcd1234wxyz', '仅工具结果', 'sk-function-secret']) assert.ok(!dump.includes(secret), '内部内容/凭据不得进入会话摘要: ' + secret)
  const ids = await readWorkbuddyArchivedIds({ dbPath: fx.dbPath })
  assert.ok(ids.has('arch-1') && ids.has('del-1') && !ids.has('real-1'))
})

await ok('WorkBuddy 定时提醒只读：只取启用且未删除，含名称/状态/下次时间；缺失库明确报不可用', async () => {
  const a = await readWorkbuddyAutomations({ dbPath: fx.dbPath })
  assert.equal(a.ok, true); assert.deepEqual(a.items.map((x) => x.name), ['晚间提醒', '早间提醒'])
  assert.ok(a.items.every((x) => x.status === 'ACTIVE' && x.nextRunAt > NOW))
  const lines = workbuddyAutomationLines(a); const summary = workbuddyAutomationSummary(a)
  assert.ok(lines[0].includes('只读') && lines.some((x) => x.includes('晚间提醒') && x.includes('启用中') && x.includes('下次')))
  assert.ok(summary.includes('2 条启用中') && summary.includes('早间提醒') && !summary.includes('已暂停提醒') && !summary.includes('已删除提醒'))
  const missing = await readWorkbuddyAutomations({ dbPath: path.join(ROOT, 'no-such.db') })
  assert.equal(missing.ok, false); assert.ok(workbuddyAutomationLines(missing)[0].includes('读取不可用')); assert.ok(workbuddyAutomationSummary(missing).includes('读取不可用'))
})

await ok('缺失库/损坏库记盲区且不影响其他来源', async () => {
  const badFile = path.join(ROOT, 'corrupt-wb.db'); fs.writeFileSync(badFile, 'not a sqlite database')
  const corrupt = await scanWorkbuddySessions({ dbPath: badFile, projectsRoot: fx.projectsRoot, days: 7, now: NOW })
  assert.equal(corrupt.sessions.length, 0); assert.ok(corrupt.stats.error)
  const collected = await collectDiscoverySources({
    settings: {}, now: NOW,
    paths: { dshRoot: path.join(ROOT, 'no-dsh'), workspaceFile: path.join(ROOT, 'no-ws.json'), opencodeDb: path.join(ROOT, 'no-oc.db'), hermesDb: path.join(ROOT, 'no-hermes.db'), workbuddyDb: path.join(ROOT, 'no-wb.db'), workbuddyProjectsRoot: fx.projectsRoot },
  })
  const wb = collected.sources.find((s) => s.agent === WORKBUDDY_AGENT)
  assert.equal(wb.ok, false); assert.equal(wb.error, '数据库不存在')
  assert.ok(collected.blindSpots.some((x) => x.includes('WorkBuddy 桌面会话不可读') && x.includes('数据库不存在')))
  assert.ok(collected.blindSpots.some((x) => x.includes('DSH 会话目录不可读')) && collected.blindSpots.some((x) => x.includes('opencode')))
  const wb2 = collected.sources.find((s) => s.agent === WORKBUDDY_AGENT)
  assert.ok(wb2.path.includes('no-wb.db'))
})

await ok('collectInsightSessions 合并 WorkBuddy 桌面会话且不夹带归档/测试；实时同步对显式绑定任务刷新 running→ended（超过 10 分钟窗口仍刷新）', async () => {
  const r = await collectInsightSessions({ analysisRange: '7d' }, NOW, 0)
  assert.ok(!r.errors[WORKBUDDY_AGENT])
  const wbSessions = r.sessions.filter((s) => s.agent === WORKBUDDY_AGENT)
  assert.deepEqual(wbSessions.map((s) => s.id).sort(), ['done-1', 'fail-1', 'real-1'])
  assert.equal(wbSessions.find((s) => s.id === 'real-1').key, 'workbuddy-desktop:real-1')

  const liveFx = makeWorkbuddyFixture('live', NOW)
  process.env.DZG_WORKBUDDY_DB = liveFx.dbPath; process.env.DZG_WORKBUDDY_PROJECTS = liveFx.projectsRoot
  const store = createStore(path.join(ROOT, 'store-live'))
  store.saveTasks([{ id: 'task-live', title: '真实任务', status: 'waiting', nextStep: '等老板授权', agent: WORKBUDDY_AGENT, sessionId: 'real-1', sessionKeys: ['workbuddy-desktop:real-1'], createdAt: NOW, updatedAt: NOW, pinnedFields: ['status'], advancePolicy: 'manual' }])
  const settings = store.loadSettings()
  const emptyCollect = async () => ({ sessions: [] })
  const r1 = await runLiveEvidenceSync({ store, settings, now: NOW, collect: emptyCollect })
  assert.equal(r1.ok, true)
  let t = store.loadTasks().find((x) => x.id === 'task-live')
  assert.equal(t.liveTurnState, 'running'); assert.equal(t.status, 'waiting')
  assert.equal(t.latestUserText, '请继续，api_key=[已隐藏]')
  assert.equal(t.latestAssistantText, '已完成阶段一，token=[已隐藏]')
  assert.equal(t.latestActivityAt, NOW)
  assert.deepEqual(t.pinnedFields, ['status'])

  const db = new DatabaseSync(liveFx.dbPath)
  patchRow(db, 'sessions', 'real-1', { status: 'completed', updated_at: NOW + 5000, last_activity_at: NOW + 5000 })
  db.close()
  appendLines(liveFx.log('real-1'), [msg('user', NOW + 1000, userText('第三个问题')), msg('assistant', NOW + 2000, assistantText('全部完成'))])
  const r2 = await runLiveEvidenceSync({ store, settings, now: NOW + 30 * MIN, collect: emptyCollect })
  assert.equal(r2.ok, true)
  t = store.loadTasks().find((x) => x.id === 'task-live')
  assert.equal(t.liveTurnState, 'ended'); assert.equal(t.status, 'waiting')
  assert.equal(t.latestUserText, '第三个问题'); assert.equal(t.latestAssistantText, '全部完成')
  assert.equal(t.latestActivityAt, NOW + 5000)
  process.env.DZG_WORKBUDDY_DB = fx.dbPath; process.env.DZG_WORKBUDDY_PROJECTS = fx.projectsRoot
})

await ok('今日会话发现：WorkBuddy 新建/已关联、改名/新消息/新完成分类；归档/测试不冒充任务；盲区照实报', async () => {
  const fx2 = makeWorkbuddyFixture('discover', NOW)
  const store = createStore(path.join(ROOT, 'store-discover'))
  store.saveTasks([{ id: 'task-real', title: '做一份真实报告', status: 'doing', agent: WORKBUDDY_AGENT, sessionId: 'real-1', sessionKeys: ['workbuddy-desktop:real-1'], createdAt: NOW, updatedAt: NOW }])
  const settings = store.loadSettings()
  const paths = { dshRoot: path.join(ROOT, 'no-dsh'), workspaceFile: path.join(ROOT, 'no-ws.json'), opencodeDb: path.join(ROOT, 'no-oc.db'), hermesDb: path.join(ROOT, 'no-hermes.db'), workbuddyDb: fx2.dbPath, workbuddyProjectsRoot: fx2.projectsRoot }
  const p1 = await discoverSessionChanges({ store, settings, now: NOW, paths })
  const wbSrc = p1.sources.find((s) => s.agent === WORKBUDDY_AGENT)
  assert.equal(wbSrc.ok, true); assert.equal(wbSrc.read, 3); assert.equal(wbSrc.skipped.test, 1); assert.equal(wbSrc.skipped.archived, 1)
  assert.ok(!p1.blindSpots.some((x) => x.includes('WorkBuddy')))
  assert.deepEqual(p1.changes.map((x) => x.id).sort(), ['done-1', 'fail-1', 'real-1'])
  const real = p1.changes.find((x) => x.id === 'real-1')
  assert.ok(real.flags.includes('new')); assert.equal(real.linkedTaskId, 'task-real'); assert.equal(real.agent, WORKBUDDY_AGENT)
  assert.ok(!JSON.stringify(real).includes('sk-1234567890') && !JSON.stringify(real).includes('内部推理'))
  assert.ok(!p1.changes.some((x) => x.id === 'test-1' || x.id === 'arch-1'))
  const persisted = store.loadState(); persisted.sessionDiscovery = p1.nextState; store.saveState(persisted)

  const db = new DatabaseSync(fx2.dbPath)
  patchRow(db, 'sessions', 'real-1', { title: '改名为真实报告2', status: 'completed', updated_at: NOW + 1000, last_activity_at: NOW + 1000 })
  db.close()
  appendLines(fx2.log('real-1'), [msg('user', NOW + 500, userText('<user_query>第二步继续</user_query>')), msg('assistant', NOW + 900, assistantText('第二步完成'))])
  const p2 = await discoverSessionChanges({ store, settings, now: NOW + 2000, paths })
  const changed = p2.changes.find((x) => x.id === 'real-1')
  assert.ok(changed.flags.includes('renamed') && changed.flags.includes('newMessages') && changed.flags.includes('completed'), 'flags=' + JSON.stringify(changed?.flags))
  assert.equal(changed.title, '改名为真实报告2'); assert.equal(changed.prevTitle, '做一份真实报告')
  assert.equal(changed.linkedTaskId, 'task-real')
  assert.ok(changed.summary.includes('第二步继续') && changed.summary.includes('第二步完成') && !changed.summary.includes('system-reminder'))
  assert.ok(p2.candidates.some((c) => c.meta.sessionId === 'real-1' && c.meta.sig === 'completed'))
})

await ok('派活说明与忙闲展示：workbuddy-desktop 原会话自动续接/错 session 拒绝/跨 agent 拒绝；workbuddy CLI 可新建；运行中/空闲均显示', () => {
  const task = { id: 'task-wb', agent: WORKBUDDY_AGENT, sessionId: 'real-1', sessionKeys: ['workbuddy-desktop:real-1'] }
  const auto = planDispatchRoute({ existingTask: task, agent: WORKBUDDY_AGENT })
  assert.equal(auto.ok, true); assert.equal(auto.session, 'real-1'); assert.equal(auto.autoSession, true)
  const wrong = planDispatchRoute({ existingTask: task, agent: WORKBUDDY_AGENT, session: 'other-session' })
  assert.equal(wrong.ok, false); assert.ok(wrong.error.includes('原会话是 real-1'))
  const cross = planDispatchRoute({ existingTask: task, agent: 'workbuddy' })
  assert.equal(cross.ok, false); assert.ok(cross.error.includes('不能改派'))
  const freshCli = planDispatchRoute({ agent: 'workbuddy' })
  assert.equal(freshCli.ok, true); assert.equal(freshCli.isNewSession, true)
  const explicit = planDispatchRoute({ existingTask: task, agent: WORKBUDDY_AGENT, newSession: true, cwd: 'D:/DSH Workspace' })
  assert.equal(explicit.ok, true); assert.equal(explicit.isNewSession, true)
  const text = formatDispatchSessions([{ id: 'real-1', title: '做一份真实报告', updatedAt: NOW, cwd: 'D:/proj', running: true }, { id: 'idle-2', title: '空闲会话', running: false }])
  assert.ok(text.includes('real-1 · 做一份真实报告') && text.includes('运行中'))
  assert.ok(text.includes('idle-2 · 空闲会话') && text.includes('空闲'))
  assert.ok(TOOL_HELP.dazongguan_dispatch.includes('workbuddy-desktop') && TOOL_HELP.dazongguan_dispatch.includes('workbuddy'))
})

if (ROOT.startsWith(os.tmpdir()) && path.basename(ROOT).startsWith('dazongguan-wb-test-')) fs.rmSync(ROOT, { recursive: true, force: true })
console.log(`\n${passed} workbuddy checks passed`)
