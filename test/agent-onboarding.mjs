import './isolate-env.mjs'
// 新 agent 首次接入（通用自读提示词）+ Hermes 迁移路径回归；仅使用本轮临时目录，不读真实用户数据。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AGENT_ONBOARDING_PROMPT, buildAgentOnboardingPrompt, unonboardedAgents, buildAgentOnboardingGuide } from '../lib/agent-onboarding.js'
import { resolveHermesDbPath, resolveHermesSoulPath, MIGRATED_HERMES_DB } from '../lib/source-paths.js'
import { readHermesSessions, readArchivedSessionKeys, collectInsightSessions } from '../lib/insight.js'
import { collectDiscoverySources } from '../lib/session-discovery.js'
import { planDispatchRoute, formatDispatchSessions } from '../lib/dispatch-route.js'
import { TOOL_HELP } from '../lib/tool-help.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok -', name) }
  catch (e) { console.error('FAIL -', name, '\n ', e?.stack || e); process.exitCode = 1 }
}
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-onboard-test-'))
const NOW = new Date(2027, 0, 2, 23, 0, 0).getTime()

await ok('通用首次接入提示词：只读自检、不改数据/不发消息、面向用户可见内容、tasks/reminders/notes、不编造、测试归档排除、最多 20 项', () => {
  const p = buildAgentOnboardingPrompt('workbuddy-desktop', { days: 14 })
  for (const needle of ['workbuddy-desktop', '14 天', '只读', '不要修改或删除', '不要替老板发消息', '不要输出系统提示', '工具参数', 'token', 'tasks', 'reminders', 'notes', '不要编造', '排除测试', '已归档', '最多 20 项', '不要改动、创建、暂停或删除', '不需要再做定期自检']) assert.ok(p.includes(needle), 'prompt missing: ' + needle)
  assert.ok(!p.includes('{agent}') && !p.includes('{days}'))
  assert.ok(AGENT_ONBOARDING_PROMPT.includes('{agent}') && AGENT_ONBOARDING_PROMPT.includes('{days}'), 'template keeps placeholders')
  assert.ok(!p.includes('~/.workbuddy') && !p.includes('workbuddy.db') && !p.includes('.jsonl'), 'generic prompt must not depend on private file formats')
})

await ok('未接入 agent 识别：只提示 mesh 新出现且台账/任务都无归口记录的 agent；有任务卡/会话绑定后不再重复提示', () => {
  const meshAgents = [{ id: 'dsh' }, { id: 'new-agent', cwd: 'D:/new-agent' }, { id: 'workbuddy-desktop', cwd: 'D:/wb' }]
  const tasks = [
    { id: 't1', agent: 'workbuddy-desktop', status: 'doing', sessionId: 's-wb' },
    { id: 't2', agent: 'new-agent', status: 'todo' },
  ]
  const got = unonboardedAgents({ meshAgents, ledger: { roster: { agents: [{ id: 'dsh' }] } }, tasks })
  assert.deepEqual(got.map((x) => x.id), ['new-agent'], 'task without session binding does not count as onboarded')
  const bound = unonboardedAgents({ meshAgents, ledger: { roster: { agents: [{ id: 'dsh' }] } }, tasks: [...tasks, { id: 't3', agent: 'new-agent', status: 'doing', sessionKeys: ['new-agent:s1'] }] })
  assert.equal(bound.length, 0)
  const byMeta = unonboardedAgents({ meshAgents: [{ id: 'opencode' }], ledger: { sessionMeta: { 'opencode:x': { agent: 'opencode' } } }, tasks: [] })
  assert.equal(byMeta.length, 0)
  const byItem = unonboardedAgents({ meshAgents: [{ id: 'hermes' }], ledger: { items: [{ agents: ['hermes'] }] }, tasks: [] })
  assert.equal(byItem.length, 0)
  const archivedOnly = unonboardedAgents({ meshAgents: [{ id: 'workbuddy-desktop' }], ledger: {}, tasks: [{ id: 'old', agent: 'workbuddy-desktop', archived: true, sessionId: 's' }] })
  assert.equal(archivedOnly.length, 1)
})

await ok('首次接入引导：无新 agent 返回空；有新 agent 时引导用现有 dazongguan_dispatch 新建会话发一次自检，后续由大总管自己跟踪且不写本地读取器', () => {
  assert.equal(buildAgentOnboardingGuide({ meshAgents: [{ id: 'dsh' }], ledger: { roster: { agents: [{ id: 'dsh' }] } }, tasks: [] }), '')
  const g = buildAgentOnboardingGuide({ meshAgents: [{ id: 'new-agent', cwd: 'D:/new-agent' }], ledger: {}, tasks: [] })
  assert.ok(g.includes('首次接入') && g.includes('new-agent') && g.includes('D:/new-agent'))
  assert.ok(g.includes('dazongguan_dispatch') && g.includes('newSession:true'))
  assert.ok(g.includes('reminders') && g.includes('只读展示') && g.includes('不改'))
  assert.ok(g.includes('后续跟踪、派活、续聊、推进一律由大总管') && g.includes('不需要该 agent 再定期自检') && g.includes('不要为它写本地读取器'))
  assert.ok(g.includes('你是 agent「new-agent」'))
})

function makeHermesDb(file, nowSec) {
  const db = new DatabaseSync(file)
  db.exec('create table sessions (id text primary key, title text, display_name text, cwd text, started_at real, ended_at real, end_reason text, last_activity_at real, profile_name text, archived integer, auto_archived integer); create table messages (session_id text, role text, content text, timestamp real)')
  db.prepare('insert into sessions values (?,?,?,?,?,?,?,?,?,?,?)').run('h-act', '活跃会话', null, 'D:/h', nowSec - 60, null, null, nowSec - 5, 'default', 0, 0)
  db.prepare('insert into sessions values (?,?,?,?,?,?,?,?,?,?,?)').run('h-arch', '归档会话', null, 'D:/h', nowSec - 60, null, null, nowSec - 5, 'default', 1, 0)
  db.prepare('insert into messages values (?,?,?,?)').run('h-act', 'user', 'Hermes 问题', nowSec - 30)
  db.prepare('insert into messages values (?,?,?,?)').run('h-act', 'assistant', 'Hermes 回复', nowSec - 20)
  db.close()
}

await ok('Hermes 路径修复保留：显式 > DZG_HERMES_DB > D:/hermes/state.db > 旧 LOCALAPPDATA 兼容；新路径可读、归档可读、SOUL 同目录', async () => {
  const hdir = path.join(ROOT, 'hermes-path')
  const migrated = path.join(hdir, 'migrated.db')
  const legacyRoot = path.join(hdir, 'legacyapp')
  const legacy = path.join(legacyRoot, 'hermes', 'state.db')
  fs.mkdirSync(path.join(legacyRoot, 'hermes'), { recursive: true })
  fs.writeFileSync(migrated, 'x')
  const env = { LOCALAPPDATA: legacyRoot, DZG_HERMES_DB: path.join(hdir, 'env.db') }
  assert.equal(MIGRATED_HERMES_DB, 'D:/hermes/state.db')
  assert.equal(resolveHermesDbPath({ dbPath: path.join(hdir, 'explicit.db'), env, migratedDbPath: migrated }), path.join(hdir, 'explicit.db'))
  assert.equal(resolveHermesDbPath({ env, migratedDbPath: migrated }), path.join(hdir, 'env.db'))
  assert.equal(resolveHermesDbPath({ env: { LOCALAPPDATA: legacyRoot }, migratedDbPath: migrated }), migrated)
  fs.unlinkSync(migrated)
  fs.writeFileSync(legacy, 'x')
  assert.equal(resolveHermesDbPath({ env: { LOCALAPPDATA: legacyRoot }, migratedDbPath: migrated }), legacy)
  fs.unlinkSync(legacy)
  assert.equal(resolveHermesDbPath({ env: { LOCALAPPDATA: legacyRoot }, migratedDbPath: migrated }), migrated)
  assert.equal(resolveHermesSoulPath({ env: {}, migratedDbPath: migrated }), path.join(path.dirname(migrated), 'SOUL.md'))
  const hfile = path.join(ROOT, 'hermes', 'state.db')
  fs.mkdirSync(path.dirname(hfile), { recursive: true })
  makeHermesDb(hfile, Math.floor(NOW / 1000))
  const hs = await readHermesSessions({ dbPath: hfile, now: NOW, days: 3650 })
  assert.deepEqual(hs.map((s) => s.id), ['h-act'])
  assert.equal(hs[0].lastUserText, 'Hermes 问题'); assert.equal(hs[0].lastAssistantText, 'Hermes 回复')
  const keys = await readArchivedSessionKeys({ dshWorkspaceFile: path.join(ROOT, 'no-ws.json'), opencodeDb: path.join(ROOT, 'no-oc.db'), hermesDb: hfile })
  assert.ok(keys.has('hermes:h-arch') && !keys.has('hermes:h-act'))
})

await ok('私有本地读取器已撤：无 WorkBuddy 读取器/测试文件，发现与了解你不再纳入 WorkBuddy 本地会话，状态与 E6 不再读其私有提醒库', async () => {
  for (const f of ['lib/workbuddy.js', 'test/workbuddy.mjs']) assert.equal(fs.existsSync(path.join(process.cwd(), f)), false, f + ' should be removed')
  for (const f of ['lib/insight.js', 'lib/session-discovery.js', 'lib/progress.js', 'lib/engine.js', 'index.js']) {
    const src = fs.readFileSync(f, 'utf8')
    assert.ok(!src.includes('workbuddy.js') && !src.includes('readWorkbuddy') && !src.includes('DZG_WORKBUDDY'), f + ' must not reference private WorkBuddy readers')
  }
  assert.ok(fs.readFileSync('index.js', 'utf8').includes('buildAgentOnboardingGuide'))
  const collected = await collectDiscoverySources({ settings: {}, now: NOW, paths: { dshRoot: path.join(ROOT, 'no-dsh'), workspaceFile: path.join(ROOT, 'no-ws.json'), opencodeDb: path.join(ROOT, 'no-oc.db'), hermesDb: path.join(ROOT, 'no-hermes.db') } })
  assert.ok(!collected.sources.some((s) => s.agent === 'workbuddy-desktop' || s.agent === 'workbuddy'))
  const insight = await collectInsightSessions({ analysisRange: '7d' }, NOW, 0)
  assert.ok(!insight.sessions.some((s) => s.agent === 'workbuddy-desktop' || s.agent === 'workbuddy'))
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'))
  assert.ok(pkg.scripts.test.includes('node test/agent-onboarding.mjs') && !pkg.scripts.test.includes('workbuddy.mjs'))
  assert.equal(pkg.version, '0.5.2')
})

await ok('派活与忙闲展示保留：workbuddy-desktop 自动续接原会话/错 session 拒绝/跨 agent 拒绝；sessions 空闲与运行中；帮助含两入口', () => {
  const task = { id: 'task-wb', agent: 'workbuddy-desktop', sessionId: 'real-1', sessionKeys: ['workbuddy-desktop:real-1'] }
  const auto = planDispatchRoute({ existingTask: task, agent: 'workbuddy-desktop' })
  assert.equal(auto.ok, true); assert.equal(auto.session, 'real-1'); assert.equal(auto.autoSession, true)
  assert.equal(planDispatchRoute({ existingTask: task, agent: 'workbuddy-desktop', session: 'other' }).ok, false)
  assert.equal(planDispatchRoute({ existingTask: task, agent: 'workbuddy' }).ok, false)
  const text = formatDispatchSessions([{ id: 'a', title: '运行会话', running: true }, { id: 'b', title: '空闲会话', running: false }])
  assert.ok(text.includes('运行中') && text.includes('空闲'))
  assert.ok(TOOL_HELP.dazongguan_dispatch.includes('workbuddy-desktop') && TOOL_HELP.dazongguan_dispatch.includes('workbuddy'))
})

if (ROOT.startsWith(os.tmpdir()) && path.basename(ROOT).startsWith('dazongguan-onboard-test-')) fs.rmSync(ROOT, { recursive: true, force: true })
console.log(`\n${passed} agent-onboarding checks passed`)
