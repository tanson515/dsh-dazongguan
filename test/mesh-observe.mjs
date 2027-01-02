import './isolate-env.mjs'
// 大总管接入 agent-mesh 通用会话观测层（contract v1）回归：全部用本机 mock mesh 服务 + 临时数据目录，
// 不访问真实 4317、不读写真实用户数据。首行 isolate-env 默认 DZG_MESH_DISABLED=1 保持其他旧测试不变。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import {
  readMeshObservations, readMeshArchivedKeys, readMeshReminders, readMeshBoundSessions,
  formatMeshReminderLines, formatMeshReminderSummary, isMeshObserveEnabled, clearMeshObserveCaches,
} from '../lib/mesh-observe.js'
import { collectInsightSessions, readArchivedSessionKeys, prepareInsight } from '../lib/insight.js'
import { collectDiscoverySources, discoverSessionChanges } from '../lib/session-discovery.js'
import { runLiveEvidenceSync, liveTurnStateOfSession } from '../lib/progress.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok -', name) }
  catch (e) { console.error('FAIL -', name, '\n ', e?.stack || e); process.exitCode = 1 }
}

const NOW = new Date(2027, 0, 2, 23, 0, 0).getTime()
const DAY = 86400000
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-mesh-test-'))
const REQUESTS = []
let server = null

function baseState() {
  return {
    hideCapabilities: false,
    failAgents: false,
    agents: [
      { id: 'dsh', type: 'dsh', cwd: 'D:/DSH Workspace', capabilities: { sessions: { supported: true }, transcript: { supported: true }, archive: { supported: true }, reminders: { supported: false } } },
      {
        id: 'workbuddy-desktop', type: 'workbuddy-desktop', cwd: 'D:/wb',
        capabilities: {
          sessions: { supported: true }, transcript: { supported: true },
          archive: { supported: true, modes: ['flag', 'includeArchived', 'includeDeleted'] },
          reminders: { supported: true },
        },
      },
      {
        id: 'antigravity-desktop', type: 'antigravity-desktop', cwd: 'D:/ag',
        capabilities: { sessions: { supported: true }, transcript: { supported: true }, archive: { supported: false, reason: 'no archive concept' }, reminders: { supported: false, reason: 'no reminders concept' } },
      },
      { id: 'broken-agent', type: 'workbuddy', cwd: 'D:/x', capabilities: { sessions: { supported: false, reason: 'listing disabled for test' } } },
    ],
    sessions: {
      'dsh': [{ id: 'dsh-1', title: 'dsh 本地会话不应从 mesh 重复取', cwd: 'D:/x', createdAt: NOW - 600000, updatedAt: NOW - 60000, running: true, state: 'running', archived: false, deleted: false }],
      'workbuddy-desktop': [
        { id: 'wb-run', title: '做一份真实报告', cwd: 'D:/wb', createdAt: NOW - 3600000, updatedAt: NOW - 60000, lastActivityAt: NOW - 60000, running: true, state: 'running', archived: false, deleted: false },
        { id: 'wb-wait', title: '等授权的查询', cwd: 'D:/wb', createdAt: NOW - 2 * 3600000, updatedAt: NOW - 120000, lastActivityAt: NOW - 120000, running: false, state: 'waiting', archived: false, deleted: false },
        { id: 'wb-done', title: '已完成 sk-1234567890abcdefghij', cwd: 'D:/wb', createdAt: NOW - 3 * 3600000, updatedAt: NOW - 180000, lastActivityAt: NOW - 180000, running: false, state: 'completed', archived: false, deleted: false },
        { id: 'wb-arch', title: '归档会话', cwd: 'D:/wb', createdAt: NOW - 7200000, updatedAt: NOW - 60000, running: false, state: 'archived', archived: true, deleted: false },
        { id: 'wb-del', title: '删除会话', cwd: 'D:/wb', createdAt: NOW - 7200000, updatedAt: NOW - 60000, running: false, state: 'deleted', archived: false, deleted: true },
        { id: 'wb-old', title: '很久以前', cwd: 'D:/wb', createdAt: NOW - 20 * DAY, updatedAt: NOW - 20 * DAY, lastActivityAt: NOW - 20 * DAY, running: false, state: 'completed', archived: false, deleted: false },
      ],
      'antigravity-desktop': [
        { id: 'ag-1', title: 'AG 会话', cwd: 'D:/ag?token=secret123456', createdAt: NOW - 1800000, updatedAt: NOW - 120000, running: false, state: 'unknown', archived: null, deleted: null },
      ],
    },
    messages: {
      'workbuddy-desktop:wb-run': { supported: true, total: 4, truncated: false, waiting: { known: true, pending: false, inputType: null }, messages: [{ role: 'user', text: '<system-reminder data-role="user-context">内部上下文</system-reminder><user_query>帮我看报告</user_query>', timestamp: NOW - 90000 }, { role: 'assistant', text: '正在处理报告', timestamp: NOW - 60000 }] },
      'workbuddy-desktop:wb-wait': { supported: true, total: 2, truncated: false, waiting: { known: true, pending: true, inputType: 'approval' }, messages: [{ role: 'user', text: '查询企业信息', timestamp: NOW - 200000 }, { role: 'assistant', text: '需要连接 tyc-mcp 授权后继续，等你授权 token=abcdef123456', timestamp: NOW - 120000 }] },
      'workbuddy-desktop:wb-done': { supported: true, total: 2, truncated: false, waiting: { known: true, pending: false, inputType: null }, messages: [{ role: 'user', text: '整理资料', timestamp: NOW - 300000 }, { role: 'assistant', text: '全部整理完成 <system-reminder data-role="late">内部尾部不能出现', timestamp: NOW - 180000 }] },
      'antigravity-desktop:ag-1': { supported: true, total: 1, truncated: false, waiting: { known: false, reason: 'no waiting' }, messages: [{ role: 'user', text: 'AG 问题', timestamp: NOW - 120000 }] },
    },
    reminders: {
      'workbuddy-desktop': { supported: true, reminders: [{ id: 'r1', name: '晚间提醒', status: 'ACTIVE', nextRunAt: NOW + 3600000, lastRunAt: null }, { id: 'r2', name: '早间提醒 token=abcdef123456', status: 'ACTIVE', nextRunAt: NOW + 7200000, lastRunAt: null }] },
    },
  }
}
let state = baseState()
function resetState() { state = baseState(); REQUESTS.length = 0; clearMeshObserveCaches() }

function sendJson(res, status, body) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }

server = http.createServer((req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1')
    const p = url.pathname
    REQUESTS.push(p + url.search)
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'read only mock' })
    if (p === '/agents') {
      if (state.failAgents) return sendJson(res, 500, { error: 'mock agents failure' })
      const agents = state.hideCapabilities ? state.agents.map(({ capabilities, ...rest }) => rest) : state.agents
      return sendJson(res, 200, { agents })
    }
    let m = p.match(/^\/agents\/([^/]+)\/sessions$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      const a = state.agents.find((x) => x.id === id)
      if (!a) return sendJson(res, 404, { error: 'unknown agent' })
      if (a.capabilities?.sessions?.supported === false) return sendJson(res, 200, { agent: id, supported: false, note: a.capabilities.sessions.reason || 'not supported', sessions: [] })
      let rows = [...(state.sessions[id] || [])]
      if (url.searchParams.get('includeArchived') !== 'true') rows = rows.filter((s) => s.archived !== true)
      if (url.searchParams.get('includeDeleted') !== 'true') rows = rows.filter((s) => s.deleted !== true)
      const ua = Number(url.searchParams.get('updatedAfter') || 0)
      if (ua > 0) rows = rows.filter((s) => Number(s.updatedAt || s.lastActivityAt || 0) > ua)
      const lim = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 20) || 20))
      return sendJson(res, 200, { agent: id, supported: true, sessions: rows.slice(0, lim) })
    }
    m = p.match(/^\/agents\/([^/]+)\/sessions\/([^/]+)\/messages$/)
    if (m) {
      const id = decodeURIComponent(m[1]); const sid = decodeURIComponent(m[2])
      const r = state.messages[`${id}:${sid}`]
      if (!r) return sendJson(res, 200, { agent: id, sessionId: sid, supported: false, messages: [], reason: 'no transcript' })
      return sendJson(res, 200, { agent: id, sessionId: sid, ...r })
    }
    m = p.match(/^\/agents\/([^/]+)\/reminders$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      const r = state.reminders[id]
      if (!r) return sendJson(res, 200, { agent: id, supported: false, reminders: [], reason: 'no reminders' })
      return sendJson(res, 200, { agent: id, ...r })
    }
    return sendJson(res, 404, { error: 'not found' })
  } catch (e) { return sendJson(res, 500, { error: String(e?.message || e) }) }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${server.address().port}`
const oldUrl = process.env.AGENT_MESH_URL
process.env.AGENT_MESH_URL = baseUrl
delete process.env.DZG_MESH_DISABLED

await ok('readMeshObservations：读取非本地助手（跳过 dsh/opencode/hermes 本地三源），状态/等待/可见文本/窗口/归档删除过滤正确，不支持助手记错误', async () => {
  resetState()
  assert.equal(isMeshObserveEnabled(), true)
  const r = await readMeshObservations({ days: 7, now: NOW, since: 0 })
  assert.deepEqual(r.sessions.map((s) => s.key).sort(), ['antigravity-desktop:ag-1', 'workbuddy-desktop:wb-done', 'workbuddy-desktop:wb-run', 'workbuddy-desktop:wb-wait'])
  const run = r.sessions.find((s) => s.key === 'workbuddy-desktop:wb-run')
  assert.equal(run.agent, 'workbuddy-desktop'); assert.equal(run.title, '做一份真实报告'); assert.equal(run.stateHint, 'running'); assert.equal(run.outcome, '')
  assert.equal(run.lastUserText, '帮我看报告'); assert.equal(run.lastAssistantText, '正在处理报告')
  assert.equal(run.lastUserAt, NOW - 90000); assert.equal(run.lastAssistantAt, NOW - 60000); assert.equal(run.updatedAt, NOW - 60000)
  assert.equal(run.userCount, 1); assert.equal(run.assistantCount, 1); assert.equal(run.eventCount, 4)
  assert.equal(run.meshWaiting.pending, false); assert.equal(run.meshTranscriptSupported, true)
  const wait = r.sessions.find((s) => s.key === 'workbuddy-desktop:wb-wait')
  assert.equal(wait.stateHint, 'waiting'); assert.equal(wait.meshWaiting.pending, true); assert.equal(wait.meshWaiting.inputType, 'approval')
  assert.ok(wait.lastAssistantText.includes('等你授权') && wait.lastAssistantText.includes('token=[REDACTED]') && !wait.lastAssistantText.includes('abcdef123456'))
  const done = r.sessions.find((s) => s.key === 'workbuddy-desktop:wb-done'); assert.equal(done.outcome, 'done'); assert.equal(done.stateHint, 'done')
  assert.equal(done.title, '已完成 [REDACTED]'); assert.equal(done.lastAssistantText, '全部整理完成'); assert.ok(!done.lastAssistantText.includes('内部尾部'))
  const ag = r.sessions.find((s) => s.key === 'antigravity-desktop:ag-1'); assert.equal(ag.lastUserText, 'AG 问题'); assert.equal(ag.meshState, 'unknown')
  assert.equal(ag.cwd, 'D:/ag?token=[REDACTED]')
  assert.deepEqual(r.sources.map((s) => [s.agent, s.ok, s.read]).sort(), [['antigravity-desktop', true, 1], ['broken-agent', false, 0], ['workbuddy-desktop', true, 3]])
  assert.equal(r.errors['broken-agent'], 'listing disabled for test'); assert.ok(!r.errors['workbuddy-desktop'])
  assert.ok(!JSON.stringify(r.sessions).includes('内部上下文') && !JSON.stringify(r.sessions).includes('<user_query>') && !JSON.stringify(r.sessions).includes('system-reminder'))
  assert.ok(!r.sessions.some((s) => s.agent === 'dsh'))
  assert.ok(!REQUESTS.some((x) => x.startsWith('/agents/dsh/')), '本地 DSH 不应再经 mesh 拉取（避免重复）')
  assert.ok(REQUESTS.some((x) => x.startsWith('/agents/workbuddy-desktop/sessions') && x.includes('includeArchived=false')))
})

await ok('readMeshArchivedKeys：合并归档与删除会话 key，跳过不支持归档的适配器与本地三源', async () => {
  resetState()
  const keys = await readMeshArchivedKeys()
  assert.ok(keys.has('workbuddy-desktop:wb-arch')); assert.ok(keys.has('workbuddy-desktop:wb-del'))
  assert.ok(!keys.has('workbuddy-desktop:wb-run')); assert.ok(!keys.has('workbuddy-desktop:wb-wait'))
  assert.ok(![...keys].some((k) => k.startsWith('dsh:'))); assert.ok(![...keys].some((k) => k.startsWith('antigravity-desktop:')))
  assert.ok(!REQUESTS.some((x) => x.includes('/agents/antigravity-desktop/sessions') && x.includes('includeArchived=true')))
})

await ok('collectInsightSessions 与 readArchivedSessionKeys 接入 mesh 来源且不重复本地三源', async () => {
  resetState()
  const res = await collectInsightSessions({ analysisRange: '7d' }, NOW, 0)
  const meshKeys = res.sessions.filter((s) => s.mesh === true).map((s) => s.key).sort()
  assert.deepEqual(meshKeys, ['antigravity-desktop:ag-1', 'workbuddy-desktop:wb-done', 'workbuddy-desktop:wb-run', 'workbuddy-desktop:wb-wait'])
  assert.equal(res.sessions.filter((s) => s.agent === 'workbuddy-desktop').length, 3)
  assert.ok(res.warnings && res.warnings['mesh:broken-agent'])
  assert.ok(!res.errors['workbuddy-desktop'])
  const arc = await readArchivedSessionKeys({ dshWorkspaceFile: path.join(TMP, 'no-ws.json'), opencodeDb: path.join(TMP, 'no-oc.db'), hermesDb: path.join(TMP, 'no-h.db') })
  assert.ok(arc.has('workbuddy-desktop:wb-arch') && arc.has('workbuddy-desktop:wb-del'))
})

await ok('collectDiscoverySources/discoverSessionChanges：mesh 来源进入今日发现、已关联任务绑定、改名+新消息+新完成分类，不支持助手列盲区', async () => {
  resetState()
  const store = createStore(path.join(TMP, 'store-discover'))
  store.saveTasks([{ id: 'task-wb', title: '做一份真实报告', status: 'doing', agent: 'workbuddy-desktop', sessionId: 'wb-run', sessionKeys: ['workbuddy-desktop:wb-run'], createdAt: NOW - 3600000, updatedAt: NOW - 3600000 }])
  const settings = store.loadSettings()
  const paths = { dshRoot: path.join(TMP, 'no-dsh'), workspaceFile: path.join(TMP, 'no-ws.json'), opencodeDb: path.join(TMP, 'no-oc.db'), hermesDb: path.join(TMP, 'no-h.db') }
  const col = await collectDiscoverySources({ settings, now: NOW, since: NOW - DAY, paths })
  assert.deepEqual(col.sessions.map((s) => s.key).sort(), ['antigravity-desktop:ag-1', 'workbuddy-desktop:wb-done', 'workbuddy-desktop:wb-run', 'workbuddy-desktop:wb-wait'])
  assert.ok(col.sources.some((s) => s.agent === 'workbuddy-desktop' && s.ok === true && s.read === 3 && s.path === 'agent-mesh'))
  assert.ok(col.sources.some((s) => s.agent === 'antigravity-desktop' && s.ok === true && s.read === 1))
  assert.ok(col.sources.some((s) => s.agent === 'broken-agent' && s.ok === false))
  assert.ok(!col.sources.some((s) => s.agent === 'antigravity' && s.error === '未接入稳定会话读取器'), 'mesh 接入后不再报旧的 Antigravity 未接入静态盲区')
  assert.ok(!col.blindSpots.includes('Antigravity 未接入会话读取（当前无法自动发现它的新会话）'))
  assert.ok(col.blindSpots.some((x) => x.includes('agent-mesh') && x.includes('broken-agent')))
  const p1 = await discoverSessionChanges({ store, settings, now: NOW, paths })
  assert.equal(p1.changes.length, 4)
  const real = p1.changes.find((x) => x.id === 'wb-run')
  assert.ok(real.flags.includes('new')); assert.equal(real.linkedTaskId, 'task-wb'); assert.equal(real.agent, 'workbuddy-desktop')
  assert.ok(real.summary.includes('帮我看报告') && real.summary.includes('正在处理报告'))
  assert.ok(p1.candidates.some((c) => c.meta.sessionId === 'wb-run' && c.meta.agent === 'workbuddy-desktop'))
  const st = store.loadState(); st.sessionDiscovery = p1.nextState; store.saveState(st)

  const wbRun = state.sessions['workbuddy-desktop'].find((s) => s.id === 'wb-run')
  wbRun.title = '做一份真实报告2'; wbRun.state = 'completed'; wbRun.running = false; wbRun.updatedAt = NOW + 1000; wbRun.lastActivityAt = NOW + 900
  state.messages['workbuddy-desktop:wb-run'].messages.push({ role: 'user', text: '第二步继续', timestamp: NOW + 500 }, { role: 'assistant', text: '第二步完成', timestamp: NOW + 900 })
  state.messages['workbuddy-desktop:wb-run'].total = 6
  delete state.messages['workbuddy-desktop:wb-run'].waiting
  const p2 = await discoverSessionChanges({ store, settings, now: NOW + 2000, paths })
  const changed = p2.changes.find((x) => x.id === 'wb-run')
  assert.ok(changed, 'wb-run must appear in changes after update')
  assert.ok(changed.flags.includes('renamed') && changed.flags.includes('newMessages') && changed.flags.includes('completed'), 'flags=' + JSON.stringify(changed.flags))
  assert.equal(changed.title, '做一份真实报告2'); assert.equal(changed.prevTitle, '做一份真实报告'); assert.equal(changed.linkedTaskId, 'task-wb')
  assert.ok(changed.summary.includes('第二步继续') && changed.summary.includes('第二步完成'))
  assert.ok(p2.candidates.some((c) => c.meta.sessionId === 'wb-run' && c.meta.sig === 'completed'))
})

await ok('runLiveEvidenceSync：mesh 显式绑定任务更新最新可见消息/活动时间/状态（运行→结束、等待→等待不自动改 manual 状态），超出 10 分钟窗口仍刷新', async () => {
  resetState()
  assert.equal(liveTurnStateOfSession({ agent: 'workbuddy-desktop', stateHint: 'running', outcome: '' }), 'running')
  assert.equal(liveTurnStateOfSession({ agent: 'workbuddy-desktop', stateHint: 'waiting', outcome: '' }), 'waiting')
  assert.equal(liveTurnStateOfSession({ agent: 'workbuddy-desktop', stateHint: 'done', outcome: 'done' }), 'ended')
  assert.equal(liveTurnStateOfSession({ agent: 'antigravity-desktop', stateHint: 'idle', outcome: '' }), 'ended')
  const store = createStore(path.join(TMP, 'store-live'))
  store.saveTasks([
    { id: 'task-live', title: '真实任务', status: 'waiting', nextStep: '等老板授权', agent: 'workbuddy-desktop', sessionId: 'wb-run', sessionKeys: ['workbuddy-desktop:wb-run'], pinnedFields: ['status'], advancePolicy: 'manual', createdAt: NOW - 3600000, updatedAt: NOW - 60000 },
    { id: 'task-wait', title: '等授权任务', status: 'waiting', agent: 'workbuddy-desktop', sessionId: 'wb-wait', sessionKeys: ['workbuddy-desktop:wb-wait'], advancePolicy: 'manual', createdAt: NOW - 3600000, updatedAt: NOW - 60000 },
  ])
  const settings = store.loadSettings()
  const r1 = await runLiveEvidenceSync({ store, settings, now: NOW })
  assert.equal(r1.ok, true)
  let t = store.loadTasks().find((x) => x.id === 'task-live')
  assert.equal(t.liveTurnState, 'running'); assert.equal(t.status, 'waiting'); assert.deepEqual(t.pinnedFields, ['status'])
  assert.equal(t.latestUserText, '帮我看报告'); assert.equal(t.latestAssistantText, '正在处理报告')
  assert.equal(t.latestUserAt, NOW - 90000); assert.equal(t.latestAssistantAt, NOW - 60000); assert.ok(t.latestActivityAt >= NOW - 60000)
  let tw = store.loadTasks().find((x) => x.id === 'task-wait')
  assert.equal(tw.liveTurnState, 'waiting'); assert.equal(tw.status, 'waiting'); assert.ok(tw.latestAssistantText.includes('等你授权'))

  const wbRun = state.sessions['workbuddy-desktop'].find((s) => s.id === 'wb-run')
  wbRun.state = 'completed'; wbRun.updatedAt = NOW + 5000; wbRun.lastActivityAt = NOW + 4500
  state.messages['workbuddy-desktop:wb-run'].messages.push({ role: 'user', text: '最后追问', timestamp: NOW + 4000 }, { role: 'assistant', text: '全部完成', timestamp: NOW + 4500 })
  state.messages['workbuddy-desktop:wb-run'].total = 8
  // 30 分钟后：常规实时层只看最近 10 分钟（该会话 updatedAt 已不在此窗口），显式绑定刷新仍应更新状态/文本。
  const r2 = await runLiveEvidenceSync({ store, settings, now: NOW + 30 * 60000 })
  assert.equal(r2.ok, true)
  t = store.loadTasks().find((x) => x.id === 'task-live')
  assert.equal(t.liveTurnState, 'ended'); assert.equal(t.status, 'waiting'); assert.deepEqual(t.pinnedFields, ['status'])
  assert.equal(t.latestUserText, '最后追问'); assert.equal(t.latestAssistantText, '全部完成')
  assert.equal(t.latestUserAt, NOW + 4000); assert.equal(t.latestAssistantAt, NOW + 4500); assert.ok(t.latestActivityAt >= NOW + 5000)
  tw = store.loadTasks().find((x) => x.id === 'task-wait'); assert.equal(tw.liveTurnState, 'waiting'); assert.equal(tw.status, 'waiting')
})

await ok('readMeshBoundSessions：只为活跃且显式绑定的 mesh 会话取数，忽略已归档/已完成/本地三源任务', async () => {
  resetState()
  const res = await readMeshBoundSessions({
    tasks: [
      { id: 'a', status: 'waiting', agent: 'workbuddy-desktop', sessionId: 'wb-done' },
      { id: 'b', status: 'doing', sessionKeys: ['antigravity-desktop:ag-1'] },
      { id: 'c', status: 'done', agent: 'workbuddy-desktop', sessionId: 'wb-run' },
      { id: 'd', status: 'doing', archived: true, agent: 'workbuddy-desktop', sessionId: 'wb-wait' },
      { id: 'e', status: 'doing', agent: 'dsh', sessionId: 'dsh-1' },
    ],
    now: NOW,
  })
  assert.deepEqual(res.sessions.map((s) => s.key).sort(), ['antigravity-desktop:ag-1', 'workbuddy-desktop:wb-done'])
  assert.ok(!REQUESTS.some((x) => x.includes('wb-run') || x.startsWith('/agents/dsh/')))
})

await ok('readMeshReminders/格式化：只读展示启用中提醒；无能力或网关不可用时明确提示读取不可用', async () => {
  resetState()
  const r = await readMeshReminders()
  assert.equal(r.ok, true); assert.equal(r.disabled, false)
  assert.deepEqual(r.items.map((x) => x.name), ['晚间提醒', '早间提醒 token=[REDACTED]'])
  assert.ok(r.items.every((x) => x.status === 'ACTIVE' && x.agentId === 'workbuddy-desktop' && x.nextRunAt > NOW))
  const lines = formatMeshReminderLines(r); const summary = formatMeshReminderSummary(r)
  assert.ok(lines[0].includes('只读') && lines.some((x) => x.includes('晚间提醒') && x.includes('启用中') && x.includes('下次')))
  assert.ok(summary.includes('只读') && summary.includes('2 条启用中') && summary.includes('早间提醒 token=[REDACTED]'))
  assert.ok(!JSON.stringify(r).includes('abcdef123456'))
  state.hideCapabilities = true
  const old = await readMeshReminders()
  assert.equal(old.ok, false); assert.ok(formatMeshReminderLines(old)[0].includes('读取不可用')); assert.ok(formatMeshReminderSummary(old).includes('读取不可用'))
  state.hideCapabilities = false
  state.failAgents = true
  const bad = await readMeshReminders()
  assert.equal(bad.ok, false); assert.ok(formatMeshReminderLines(bad)[0].includes('读取不可用'))
  state.failAgents = false
  assert.equal(formatMeshReminderSummary({ disabled: true, items: [] }), '')
  // 仅配置本地三源（全部跳过）时不应误报“需更新网关”
  state = baseState(); state.agents = state.agents.filter((a) => ['dsh', 'opencode', 'hermes'].includes(a.id)); clearMeshObserveCaches()
  const localOnly = await readMeshReminders()
  assert.equal(localOnly.ok, true); assert.equal(localOnly.disabled, false); assert.deepEqual(localOnly.items, []); assert.ok(!formatMeshReminderSummary(localOnly).includes('不可用'))
})

await ok('降级与隔离：网关不可用时盲区且不抛；DZG_MESH_DISABLED=1 时保持旧行为（旧 Antigravity 静态盲区）、不请求 mesh', async () => {
  resetState()
  const store = createStore(path.join(TMP, 'store-down'))
  const settings = store.loadSettings()
  const paths = { dshRoot: path.join(TMP, 'no-dsh'), workspaceFile: path.join(TMP, 'no-ws.json'), opencodeDb: path.join(TMP, 'no-oc.db'), hermesDb: path.join(TMP, 'no-h.db') }
  process.env.AGENT_MESH_URL = 'http://127.0.0.1:1'
  const down = await readMeshObservations({ days: 2, now: NOW })
  assert.ok(down.unavailable); assert.equal(down.sessions.length, 0)
  const colDown = await collectDiscoverySources({ settings, now: NOW, since: NOW - DAY, paths })
  assert.ok(colDown.blindSpots.some((x) => x.includes('agent-mesh 通用会话观测不可用')))
  assert.ok(colDown.sources.some((s) => s.agent === 'dsh') && colDown.sources.some((s) => s.agent === 'opencode') && colDown.sources.some((s) => s.agent === 'hermes'), '本地三源仍照常扫描')
  assert.equal((await readMeshReminders()).ok, false)
  process.env.AGENT_MESH_URL = baseUrl

  process.env.DZG_MESH_DISABLED = '1'
  resetState()
  const off = await readMeshObservations({ days: 2, now: NOW })
  assert.equal(off.disabled, true); assert.equal(off.sessions.length, 0); assert.equal(REQUESTS.length, 0)
  const colOff = await collectDiscoverySources({ settings, now: NOW, since: NOW - DAY, paths })
  assert.ok(colOff.blindSpots.includes('Antigravity 未接入会话读取（当前无法自动发现它的新会话）'))
  assert.ok(!colOff.blindSpots.some((x) => x.includes('agent-mesh 通用会话观测不可用')))
  assert.ok(!REQUESTS.some((x) => x.startsWith('/agents')))
  assert.deepEqual(formatMeshReminderLines(await readMeshReminders()), [])
  delete process.env.DZG_MESH_DISABLED
})

await ok('P1：mesh 观测失败/某助手不支持只记 warnings，不进入 errors，不阻断 prepareInsight 与 E5/夜间维护', async () => {
  resetState()
  const store = createStore(path.join(TMP, 'store-insight-warning'))
  const settings = store.loadSettings()
  const r1 = await collectInsightSessions(settings, NOW, 0)
  assert.deepEqual(r1.errors, {}, 'unsupported mesh agent must not be a fatal insight error')
  assert.ok(r1.warnings && r1.warnings['mesh:broken-agent'])
  const p1 = await prepareInsight(store, settings, NOW)
  assert.deepEqual(p1.errors, {}, 'prepareInsight must not fail because a mesh agent is unsupported')
  assert.ok(p1.warnings && p1.warnings['mesh:broken-agent'])
  const old = process.env.AGENT_MESH_URL
  process.env.AGENT_MESH_URL = 'http://127.0.0.1:1'
  try {
    const r2 = await collectInsightSessions(settings, NOW, 0)
    assert.deepEqual(r2.errors, {}, 'mesh unavailable must not be a fatal insight error')
    assert.ok(r2.warnings && r2.warnings.mesh)
    const p2 = await prepareInsight(store, settings, NOW)
    assert.deepEqual(p2.errors, {}, 'mesh unavailable must not block insight/maintenance/E5')
    assert.ok(p2.warnings && p2.warnings.mesh)
  } finally { process.env.AGENT_MESH_URL = old }
})

await new Promise((resolve) => server.close(resolve))
if (oldUrl === undefined) delete process.env.AGENT_MESH_URL
else process.env.AGENT_MESH_URL = oldUrl
if (TMP.startsWith(os.tmpdir()) && path.basename(TMP).startsWith('dazongguan-mesh-test-')) fs.rmSync(TMP, { recursive: true, force: true })
console.log(`\n${passed} mesh-observe checks passed`)
