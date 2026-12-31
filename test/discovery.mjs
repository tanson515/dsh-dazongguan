import './isolate-env.mjs'
// 2026-12-29 漏读新会话修复回归：真实事件时间、跨工作区今日发现、固定输入/审计、任务会话关联、
// 关注↔DSH 日程对账、执行健康、旧结果不重报。全部隔离 DSH_HOME + 临时 store，不碰真实用户数据。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createEngine } from '../lib/engine.js'
import { parseDshSessionLog } from '../lib/dsh-session-log.js'
import { discoverSessionChanges, buildSessionDiscoveryBlock, collectDiscoverySources, markDiscoveryNotified, discoverySummaryText, recordSessionNoCard } from '../lib/session-discovery.js'
import { reconcileWatchSchedules, readDshSchedules, buildWatchScheduleBlock, matchWatchSchedule, watchScheduleShortNotice } from '../lib/watch-schedule.js'
import { computeExecHealth, buildExecHealthBlock, summarizeTurnLog } from '../lib/exec-health.js'
import { filterStaleNewResults, isFreshActivity, latestTaskActivity } from '../lib/insight.js'
import { scanSchedules, isRecurringSchedule, completedOneTimeSchedule, hashId } from '../lib/sources.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok -', name) }
  catch (e) { console.error('FAIL -', name, '\n ', e?.stack || e); process.exitCode = 1 }
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-discovery-'))
const HOME = path.join(ROOT, 'dsh-home')
const DSH_ROOT = path.join(HOME, 'sessions')
const WS_A = '--D-DSH~0020Workspace--'
const WS_B = '--C-Users-tanso-Documents-deepseek-harness-default-workspace--'
const NOW = new Date(2026, 11, 29, 18, 0, 0).getTime()
fs.mkdirSync(path.join(DSH_ROOT, WS_A), { recursive: true })
fs.mkdirSync(path.join(DSH_ROOT, WS_B), { recursive: true })
fs.mkdirSync(path.join(HOME, 'storages'), { recursive: true })
process.env.DSH_HOME = HOME
process.env.DZG_OPENCODE_DB = path.join(ROOT, 'missing-opencode.db')
process.env.DZG_HERMES_DB = path.join(ROOT, 'missing-hermes.db')

function writeLog(ws, id, lines) {
  const dir = path.join(DSH_ROOT, ws, id)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl')
  fs.writeFileSync(file, lines.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  return file
}
function appendLines(file, lines) { fs.appendFileSync(file, lines.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8') }
function baseLines({ id, title, oldTitle = '', cwd, createdAt, lastAt, outcome = 'completed', userTexts = ['帮我处理这件事'], assistantTexts = ['好的，已经处理完'], depth = 0 }) {
  const lines = [{ type: 'session', id, cwd, createdAt, agentPreset: 'default', delegationDepth: depth }]
  if (oldTitle) lines.push({ type: 'session/title', time: createdAt + 1000, data: { title: oldTitle } })
  if (title) lines.push({ type: 'session/title', time: lastAt - 1000, data: { title } })
  const n = Math.max(userTexts.length, assistantTexts.length)
  for (let i = 0; i < n; i++) {
    const mid = createdAt + Math.floor(((lastAt - createdAt) * (i + 1)) / (n + 2))
    if (userTexts[i]) lines.push({ type: 'user/message', time: mid, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userTexts[i] }] } })
    if (assistantTexts[i]) lines.push({ type: 'assistant/message', time: mid + 10, data: { content: [{ type: 'text', text: assistantTexts[i] }] } })
  }
  if (outcome) lines.push({ type: 'turn/end', time: lastAt, data: { turn: 1, reason: { kind: outcome } } })
  return lines
}

// 隔离的 DSH 夹具：两个工作区、旧会话 mtime 被今天触碰、新会话（含旧标题→新标题）、子会话、归档会话、owner 会话。
fs.writeFileSync(path.join(HOME, 'storages', 'workspace.json'), JSON.stringify({ global: { archivedSessionIds: ['session-arch'] } }), 'utf8')
const oldFile = writeLog(WS_A, 'session-mtime-old', baseLines({ id: 'session-mtime-old', title: '大总管开发和维护', cwd: 'D:/DSH Workspace', createdAt: NOW - 5 * 86400000, lastAt: NOW - 48 * 3600000, userTexts: ['老会话'], assistantTexts: ['老回复'] }))
const resumeFile = writeLog(WS_A, 'session-resume', baseLines({ id: 'session-resume', cwd: 'D:/DSH Workspace', createdAt: NOW - 3 * 3600000, lastAt: NOW - 600000, oldTitle: '你去笔记本的dsh把我的简历怎', title: '简历内容更新与投递准备', userTexts: ['帮我把简历按七项确认改好', '七项确认：教育、技能、项目、证书、求职方向、时间、投递版本'], assistantTexts: ['六份旧简历已取回', '已生成六份新版 Word 简历'] }))
const pptFile = writeLog(WS_B, 'session-ppt', baseLines({ id: 'session-ppt', title: '项目进度汇报PPT修订', cwd: 'C:/Users/tanso/Documents/deepseek-harness/default-workspace', createdAt: NOW - 5 * 3600000, lastAt: NOW - 120000, userTexts: ['把项目进度汇报PPT按最新数据修订'], assistantTexts: ['PPT 已修订到最新版'] }))
writeLog(WS_A, 'session-sub', baseLines({ id: 'session-sub', title: 'Subagent: 内部核对', cwd: 'D:/DSH Workspace', createdAt: NOW - 3600000, lastAt: NOW - 30000, userTexts: ['子任务核对'], assistantTexts: ['子任务完成'], depth: 1 }))
writeLog(WS_A, 'session-arch', baseLines({ id: 'session-arch', title: '已归档旧会话', cwd: 'D:/DSH Workspace', createdAt: NOW - 3600000, lastAt: NOW - 30000 }))
// 大总管 owner 会话日志：15 个真实 turn/end（11 成功、4 失败），另有一个 72h 外的失败不应计入窗口。
const ownerTurns = []
for (let i = 0; i < 15; i++) {
  const t = NOW - (14 - i) * 600000
  if (i % 4 === 3 || i === 14) ownerTurns.push({ type: 'turn/end', time: t, data: { turn: i + 1, reason: { kind: 'error', error: { message: i === 7 ? '429 QUOTA rate limit exceeded' : '429 QUOTA quota exhausted', code: 'QUOTA' } } } })
  else ownerTurns.push({ type: 'turn/end', time: t, data: { turn: i + 1, reason: { kind: 'completed' } } })
}
ownerTurns.push({ type: 'turn/end', time: NOW - 100 * 3600000, data: { turn: 99, reason: { kind: 'error', error: { message: 'old failure outside window', code: 'QUOTA' } } } })
writeLog(WS_A, 'session-owner', [{ type: 'session', id: 'session-owner', cwd: 'D:/DSH Workspace', createdAt: NOW - 5 * 86400000, agentPreset: 'default' }, ...ownerTurns])

function makeStore(name) {
  const store = createStore(path.join(ROOT, name))
  const s = store.loadSettings()
  s.enabled = true; s.onboardingDone = true; s.onboardingStage = 'ready'; s.channels.sessionId = 'session-owner'; s.channels.windowsToast = false; s.llm.enabled = false
  store.saveSettings(s)
  store.saveTriggers([])
  store.saveTasks([])
  store.saveWatches({ items: [], updatedAt: NOW })
  store.saveState({})
  store.saveLedger({ generatedAt: NOW, days: 7, lastScanAt: NOW, items: [], sessionMeta: {}, sessions: {}, resultsSeen: {}, habits: {}, roster: {} })
  return store
}
const store1 = makeStore('store1')

await ok('parseDshSessionLog: uses event time and outcome, keeps latest title', () => {
  const text = [
    { type: 'session', id: 's', cwd: 'D:/x', createdAt: 1000, agentPreset: 'default' },
    { type: 'session/title', time: 1100, data: { title: '旧标题' } },
    { type: 'user/message', time: 1200, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } },
    { type: 'assistant/message', time: 1300, data: { content: [{ type: 'text', text: '在的' }] } },
    { type: 'session/title', time: 1400, data: { title: '新标题' } },
    { type: 'turn/end', time: 1500, data: { reason: { kind: 'error', error: { message: '429' } } } },
  ].map((x) => JSON.stringify(x)).join('\n')
  const r = parseDshSessionLog(text)
  assert.equal(r.meta.lastEventAt, 1500); assert.equal(r.meta.eventCount, 6); assert.equal(r.meta.assistantCount, 1); assert.equal(r.meta.userCount, 1)
  assert.equal(r.meta.outcome, 'failed'); assert.equal(r.meta.lastTurnEndKind, 'error'); assert.equal(r.meta.title, '新标题')
  // 失败/完成之后又开了新一轮（turn/start 或老板新消息）但还没 turn/end：真实状态应为进行中，不能继续挂上一轮的 failed
  const resumed = [...text.split('\n'), JSON.stringify({ type: 'turn/start', time: 1600, data: { turn: 2 } }), JSON.stringify({ type: 'user/message', time: 1700, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '再试一次' }] } })].join('\n')
  const rr = parseDshSessionLog(resumed)
  assert.equal(rr.meta.outcome, ''); assert.equal(rr.meta.lastTurnEndKind, 'error'); assert.equal(rr.meta.userCount, 2)
})

let p1
await ok('跨全部工作区发现今日新会话：证据完整、旧会话只建基线、读不到的源显式报盲区', async () => {
  p1 = await discoverSessionChanges({ store: store1, settings: store1.loadSettings(), now: NOW })
  assert.equal(p1.ok, true)
  const dshSrc = p1.sources.find((s) => s.agent === 'dsh')
  assert.equal(dshSrc.ok, true); assert.equal(dshSrc.workspaces, 2); assert.ok(dshSrc.read >= 4)
  assert.ok(p1.blindSpots.some((x) => x.includes('opencode')), 'opencode 库缺失要报盲区')
  assert.ok(p1.blindSpots.some((x) => x.includes('Hermes')), 'Hermes 库缺失要报盲区')
  assert.ok(p1.blindSpots.some((x) => x.includes('Antigravity')), '未接入的 agent 要报盲区')
  assert.equal(p1.today, 2, '只有今天活跃的简历与 PPT 是新会话；旧会话只入基线；owner/子会话不计')
  assert.equal(p1.newCount, 2)
  const resume = p1.changes.find((x) => x.id === 'session-resume')
  const ppt = p1.changes.find((x) => x.id === 'session-ppt')
  assert.ok(resume && ppt, '两个工作区的新会话都在今日清单')
  assert.equal(resume.title, '简历内容更新与投递准备'); assert.equal(resume.cwd, 'D:/DSH Workspace')
  assert.equal(resume.userCount, 2); assert.equal(resume.assistantCount, 2); assert.ok(resume.eventCount >= 8)
  assert.ok(resume.summary.includes('六份旧简历已取回') || resume.summary.includes('已生成六份新版 Word 简历'))
  assert.ok(resume.evidence.lastAssistant.includes('六份新版 Word'))
  assert.ok(resume.flags.includes('new'))
  assert.equal(p1.changes.some((x) => x.id === 'session-mtime-old'), false, '旧会话 mtime 被触碰不算新变化')
  assert.equal(p1.changes.some((x) => x.id === 'session-owner'), false, 'owner 自己的会话不应算新任务')
  assert.equal(p1.changes.some((x) => x.id === 'session-sub'), false, '子会话不污染今日变化')
  assert.equal(p1.unlinked.length, 2)
  assert.equal(p1.candidates.length, 2)
  for (const c of p1.candidates) {
    assert.equal(c.noJudge, true); assert.ok(c.id.startsWith('sess-disc:')); assert.equal(c.dedupeKey, c.id); assert.ok(c.summary.includes('未关联任务'))
  }
  assert.ok(p1.candidates.some((c) => c.title.includes('简历内容更新与投递准备') && c.summary.includes('用户 2 条 / 助手 2 条')))
  assert.equal(p1.nextState.sessions['dsh:session-mtime-old'].updatedAt, NOW - 48 * 3600000, '基线用真实最后事件时间，不是 mtime')
  const block = buildSessionDiscoveryBlock(p1)
  assert.ok(block.includes('扫描日期：2026-12-29'))
  assert.ok(block.includes('DSH 2 个工作区'))
  assert.ok(block.includes('盲区'))
  assert.ok(block.includes('未关联任务'))
  assert.ok(block.includes('扫描了哪些源与工作区'))
  assert.ok(block.includes('禁止在没有枚举证据的情况下说“没有新任务”'))
  assert.ok(block.includes('dazongguan_task add（带上 sessionId='))
  assert.ok(discoverySummaryText(p1).includes('会话发现：扫描 DSH 2 个工作区'))
  // 保存基线 + 标记通知后，不重复上报
  const st = store1.loadState(); st.sessionDiscovery = p1.nextState; store1.saveState(st)
  for (const c of p1.candidates) markDiscoveryNotified(st.sessionDiscovery, p1.date, c.meta.sessionKey, c.meta.sig, NOW)
  store1.saveState(st)
})

await ok('今日索引只报一次：再次扫描无新变化、不重复候选；mtime-only 触碰旧会话仍是 0 变化', async () => {
  const p2 = await discoverSessionChanges({ store: store1, settings: store1.loadSettings(), now: NOW + 1000 })
  assert.equal(p2.freshChanges, 0); assert.equal(p2.candidates.length, 0); assert.equal(p2.today, 2)
  fs.utimesSync(oldFile, new Date(NOW + 2000), new Date(NOW + 2000))
  const p3 = await discoverSessionChanges({ store: store1, settings: store1.loadSettings(), now: NOW + 3000 })
  assert.equal(p3.freshChanges, 0); assert.equal(p3.candidates.length, 0); assert.equal(p3.today, 2)
})

await ok('会话改名 → renamed 变化与新候选（旧标题→新标题），不是新消息', async () => {
  appendLines(resumeFile, [{ type: 'session/title', time: NOW + 5000, data: { title: '简历内容更新与投递准备（定稿）' } }])
  const p4 = await discoverSessionChanges({ store: store1, settings: store1.loadSettings(), now: NOW + 6000 })
  assert.equal(p4.freshChanges, 1); assert.equal(p4.renamedCount, 1); assert.equal(p4.candidates.length, 1)
  const c = p4.candidates[0]
  assert.ok(c.title.includes('会话改名：') && c.title.includes('简历内容更新与投递准备') && c.title.includes('定稿'))
  const r = p4.changes.find((x) => x.id === 'session-resume')
  assert.ok(r.flags.includes('renamed') && !r.flags.includes('newMessages'))
  assert.equal(r.userCount, 2, '只改名不改消息计数')
  const st = store1.loadState(); st.sessionDiscovery = p4.nextState; markDiscoveryNotified(st.sessionDiscovery, p4.date, c.meta.sessionKey, c.meta.sig, NOW + 6000); store1.saveState(st)
})

await ok('新消息/新活动计入今日变化和摘要，但不逐条打扰；新完成任务生成候选', async () => {
  appendLines(pptFile, [
    { type: 'user/message', time: NOW + 7000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '再加一页里程碑' }] } },
    { type: 'assistant/message', time: NOW + 8000, data: { content: [{ type: 'text', text: '已增加里程碑页' }] } },
  ])
  const p5 = await discoverSessionChanges({ store: store1, settings: store1.loadSettings(), now: NOW + 9000 })
  assert.equal(p5.freshChanges, 1); assert.equal(p5.updatedCount, 1); assert.equal(p5.candidates.length, 0)
  const r = p5.changes.find((x) => x.id === 'session-ppt')
  assert.ok(r.flags.includes('newMessages')); assert.equal(r.userCount, 2); assert.equal(r.assistantCount, 2)
  assert.ok(r.summary.includes('再加一页里程碑'))
  const st = store1.loadState(); st.sessionDiscovery = p5.nextState; store1.saveState(st)
  // 新完成：给正在进行的会话追加 completed 事件
  const liveFile = writeLog(WS_A, 'session-live', baseLines({ id: 'session-live', title: '价格与行情跟踪脚本', cwd: 'D:/DSH Workspace', createdAt: NOW - 7200000, lastAt: NOW - 3600000, outcome: '', userTexts: ['写个比价脚本'], assistantTexts: ['脚本框架好了'] }))
  const p6a = await discoverSessionChanges({ store: store1, settings: store1.loadSettings(), now: NOW + 10000 })
  assert.ok(p6a.changes.find((x) => x.id === 'session-live')?.flags.includes('new'))
  const st2 = store1.loadState(); st2.sessionDiscovery = p6a.nextState; store1.saveState(st2)
  assert.equal(p6a.candidates.some((c) => c.meta.change === 'new'), true)
  appendLines(liveFile, [{ type: 'turn/end', time: NOW + 11000, data: { turn: 1, reason: { kind: 'completed' } } }])
  const p6 = await discoverSessionChanges({ store: store1, settings: store1.loadSettings(), now: NOW + 12000 })
  assert.equal(p6.completedCount, 1)
  const doneCand = p6.candidates.find((c) => c.meta.sessionId === 'session-live')
  assert.ok(doneCand && doneCand.title.startsWith('会话完成：') && doneCand.meta.change === 'completed')
  const st3 = store1.loadState(); st3.sessionDiscovery = p6.nextState; store1.saveState(st3)
})

await ok('任务带 sessionId 后，发现块标记“已关联任务”；其余仍未关联', async () => {
  store1.saveTasks([{ id: 'task-ppt-1', title: '项目进度汇报PPT修订', status: 'doing', sessionId: 'session-ppt', source: 'agent', createdAt: NOW, updatedAt: NOW }])
  const p7 = await discoverSessionChanges({ store: store1, settings: store1.loadSettings(), now: NOW + 13000 })
  const r = p7.changes.find((x) => x.id === 'session-ppt')
  assert.equal(r.linkedTaskId, 'task-ppt-1'); assert.equal(r.linkedTaskTitle, '项目进度汇报PPT修订')
  const resume = p7.changes.find((x) => x.id === 'session-resume'); assert.equal(resume.linkedTaskId, '')
  assert.equal(p7.unlinked.some((x) => x.id === 'session-ppt'), false); assert.equal(p7.unlinked.some((x) => x.id === 'session-resume'), true)
  assert.ok(buildSessionDiscoveryBlock(p7).includes('已关联任务 task-ppt-1'))
  // 旧版补卡/自动卡没有 sessionId，但标题与会话标题一致 → 也识别为已关联，避免重复立卡
  store1.saveTasks([{ id: 'task-ppt-1', title: '项目进度汇报PPT修订（周四进度会）', status: 'doing', source: 'agent', createdAt: NOW, updatedAt: NOW }, { id: 'task-resume-1', title: '简历内容更新与投递准备（定稿）', status: 'todo', source: 'agent', createdAt: NOW, updatedAt: NOW }])
  const p8 = await discoverSessionChanges({ store: store1, settings: store1.loadSettings(), now: NOW + 14000 })
  assert.equal(p8.changes.find((x) => x.id === 'session-resume').linkedTaskId, 'task-resume-1')
  assert.equal(p8.changes.find((x) => x.id === 'session-ppt').linkedTaskId, 'task-ppt-1', '带括号补充说明的旧任务标题也能认回同一会话')
  assert.equal(p8.unlinked.some((x) => x.id === 'session-resume'), false)
})

await ok('DSH 根目录不存在时显式报盲区，不静默返回“无新会话”', async () => {
  const miss = await collectDiscoverySources({ settings: store1.loadSettings(), now: NOW, paths: { dshRoot: path.join(ROOT, 'no-dsh-dir'), workspaceFile: path.join(ROOT, 'no-ws.json'), opencodeDb: path.join(ROOT, 'no-oc.db'), hermesDb: path.join(ROOT, 'no-h.db') } })
  const dsh = miss.sources.find((s) => s.agent === 'dsh')
  assert.equal(dsh.ok, false); assert.equal(miss.sessions.length, 0)
  assert.ok(miss.blindSpots.some((x) => x.includes('DSH 会话目录不可读')))
  const p = await discoverSessionChanges({ store: makeStore('store-miss'), settings: store1.loadSettings(), now: NOW, paths: { dshRoot: path.join(ROOT, 'no-dsh-dir'), workspaceFile: path.join(ROOT, 'no-ws.json'), opencodeDb: path.join(ROOT, 'no-oc.db'), hermesDb: path.join(ROOT, 'no-h.db') } })
  assert.equal(p.ok, true); assert.ok(p.blindSpots.some((x) => x.includes('DSH 会话目录不可读')))
  assert.ok(buildSessionDiscoveryBlock(p).includes('盲区'))
})

await ok('首次扫描时：更早创建但今天有新活动的会话记为“今日新活动”（不谎报成新会话），仍生成待核实候选', async () => {
  const rootA = path.join(ROOT, 'old-active-dsh')
  const ws = path.join(rootA, 'sessions', '--OLD--')
  fs.mkdirSync(path.join(ws, 'session-reused'), { recursive: true })
  const file = path.join(ws, 'session-reused', 'session.v4.jsonl')
  fs.writeFileSync(file, baseLines({ id: 'session-reused', title: '继续推进的老项目', cwd: 'D:/oldproj', createdAt: NOW - 7 * 86400000, lastAt: NOW - 600000, userTexts: ['继续改简历'], assistantTexts: ['已改好'] }).map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  const st = makeStore('store-oldactive')
  const p = await discoverSessionChanges({ store: st, settings: st.loadSettings(), now: NOW, paths: { dshRoot: path.join(rootA, 'sessions'), workspaceFile: path.join(rootA, 'workspace.json'), opencodeDb: path.join(ROOT, 'no-oc.db'), hermesDb: path.join(ROOT, 'no-h.db') } })
  assert.equal(p.today, 1); assert.equal(p.newCount, 0); assert.equal(p.updatedCount, 1); assert.equal(p.completedCount, 1)
  const it = p.changes[0]
  assert.ok(it.flags.includes('activity') && !it.flags.includes('new'))
  assert.ok(p.candidates.length === 1 && p.candidates[0].title.startsWith('今日新活动（已完成）：') && p.candidates[0].meta.sig === 'active')
  assert.ok(buildSessionDiscoveryBlock(p).includes('[新活动+新完成]'))
  // 同名 done/paused 旧任务不算“已关联”，只有活跃任务才算；避免标题 fallback 把旧已完成任务误当当前任务吞掉新会话
  st.saveTasks([{ id: 'task-old-same', title: '继续推进的老项目', status: 'done', source: 'agent' }, { id: 'task-old-paused', title: '继续推进的老项目（补充）', status: 'paused', source: 'agent' }])
  const pDone = await discoverSessionChanges({ store: st, settings: st.loadSettings(), now: NOW + 1000, paths: { dshRoot: path.join(rootA, 'sessions'), workspaceFile: path.join(rootA, 'workspace.json'), opencodeDb: path.join(ROOT, 'no-oc.db'), hermesDb: path.join(ROOT, 'no-h.db') } })
  assert.equal(pDone.changes[0].linkedTaskId, ''); assert.equal(pDone.unlinked.length, 1)
  st.saveTasks([{ id: 'task-active-same', title: '继续推进的老项目（继续中）', status: 'doing', source: 'agent' }])
  const pActive = await discoverSessionChanges({ store: st, settings: st.loadSettings(), now: NOW + 2000, paths: { dshRoot: path.join(rootA, 'sessions'), workspaceFile: path.join(rootA, 'workspace.json'), opencodeDb: path.join(ROOT, 'no-oc.db'), hermesDb: path.join(ROOT, 'no-h.db') } })
  assert.equal(pActive.changes[0].linkedTaskId, 'task-active-same'); assert.equal(pActive.unlinked.length, 0)
})

await ok('SELF-REVIEW 2026-12-29: 无 turn/end 的未收尾会话不谎报“进行中”；no_card 登记原因后不再重复算未关联', async () => {
  const rootA = path.join(ROOT, 'aborted-dsh')
  const ws = path.join(rootA, 'sessions', '--ABORTED--')
  fs.mkdirSync(path.join(ws, 'session-aborted'), { recursive: true })
  const file = path.join(ws, 'session-aborted', 'session.v4.jsonl')
  // 模拟被强行停止的会话：有 user/tool 活动，但日志没有任何 turn/end（临时误开会话的真实形态）
  const lines = [
    { type: 'session', id: 'session-aborted', cwd: 'D:/DSH Workspace', createdAt: NOW - 3600000, agentPreset: 'default' },
    { type: 'session/title', time: NOW - 3590000, data: { title: '误开的临时排查会话' } },
    { type: 'user/message', time: NOW - 3580000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我只读排查一下配置' }] } },
    { type: 'tool/call', time: NOW - 3570000, data: { name: 'grep' } },
    { type: 'tool/result', time: NOW - 3560000, data: {} },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n'
  fs.writeFileSync(file, lines, 'utf8')
  const st = makeStore('store-nocard')
  const paths = { dshRoot: path.join(rootA, 'sessions'), workspaceFile: path.join(rootA, 'workspace.json'), opencodeDb: path.join(ROOT, 'no-oc.db'), hermesDb: path.join(ROOT, 'no-h.db') }
  const p = await discoverSessionChanges({ store: st, settings: st.loadSettings(), now: NOW, paths })
  assert.equal(p.today, 1); assert.ok(p.changes[0].flags.includes('new')); assert.equal(p.changes[0].outcome, ''); assert.equal(p.changes[0].lastTurnEndAt, 0)
  const block = buildSessionDiscoveryBlock(p)
  assert.ok(block.includes('未收尾/可能已中断（日志无 turn/end）'), '没有收尾记录的强制停止残留不能显示为进行中')
  assert.ok(!block.includes('｜进行中｜'))
  assert.ok(p.candidates[0].summary.includes('状态：未收尾/可能已中断'))
  // 基线落盘后登记不立卡
  const st0 = st.loadState(); st0.sessionDiscovery = p.nextState; st.saveState(st0)
  assert.equal(recordSessionNoCard(st, { sessionId: 'session-aborted', reason: '', now: NOW + 1000 }).ok, false, '原因必填')
  const rec = recordSessionNoCard(st, { sessionId: 'session-aborted', reason: '派活误开的临时会话，已停止，只读无交付，不立卡', now: NOW + 1000 })
  assert.equal(rec.ok, true); assert.equal(rec.marked.length, 1)
  const p2 = await discoverSessionChanges({ store: st, settings: st.loadSettings(), now: NOW + 2000, paths })
  assert.equal(p2.unlinked.length, 0); assert.equal(p2.noCardItems.length, 1); assert.ok(p2.noCardItems[0].reason.includes('误开'))
  assert.equal(p2.candidates.length, 0)
  const b2 = buildSessionDiscoveryBlock(p2)
  assert.ok(b2.includes('已核实不立卡：派活误开的临时会话') && b2.includes('不重复催'))
  assert.ok(discoverySummaryText(p2).includes('已核实不立卡 1'))
  assert.ok(st.loadAudit(50).some((a) => a.type === 'session_discovery_no_card' && String(a.reason).includes('误开')))
})

// ── 关注 ↔ DSH 日程对账 ─────────────────────────────────────────────────────
const scheduleFile = path.join(HOME, 'storages', 'schedule.json')
function schedRec(id, title, prompt, scheduledAt, rrule) { return { id, kind: 'rrule', title, prompt, rrule, scheduledAt } }
fs.writeFileSync(scheduleFile, JSON.stringify({ global: {}, tables: { tasks: {
  price: { record: schedRec('schedule-price', '每日10点内存与SSD查价并更新曲线', '每天10点检查 16GB DDR5 笔记本内存、1TB/2TB NVMe 固态硬盘价格并更新曲线', new Date(NOW + 16 * 3600000).toISOString(), 'DTSTART;TZID=Asia/Shanghai:20261217T100000\nRRULE:FREQ=DAILY') },
  skydive: { record: schedRec('schedule-skydive', '每日扫描 Skydive 开源替代项目并生成简报', '每天09:00扫描 Skydive 开源替代项目并生成简报', new Date(NOW + 15 * 3600000).toISOString(), 'DTSTART;TZID=Asia/Shanghai:20261218T090000\nRRULE:FREQ=DAILY') },
  weiqi: { record: schedRec('schedule-weiqi', '每日跟踪围棋 AI 最新进展并简报', '关注围棋 AI 最新进展与论文，有变化才告诉老板', new Date(NOW + 14 * 3600000).toISOString(), 'DTSTART;TZID=Asia/Shanghai:20261218T080000\nRRULE:FREQ=DAILY') },
  ended: { record: schedRec('schedule-ended', '提醒老板：硬件到货，AI 硬件与摄像头项目开工', '一次性提醒硬件到货', new Date(NOW - 2 * 86400000).toISOString(), 'DTSTART;TZID=Asia/Shanghai:20261227T140000\nRRULE:FREQ=DAILY;COUNT=1') },
} } }), 'utf8')
const priceWatch = { id: 'w:price', topic: '16GB 笔记本内存和 1~2TB 固态硬盘的价格与可选型号', sources: '京东、淘宝、闲鱼搜索 16GB DDR5 笔记本内存、1TB/2TB NVMe 固态硬盘', condition: '价格明显降下来或出现高性价比型号时告诉老板', frequency: 'daily', at: '09:00', enabled: true, origin: 'chat', createdAt: NOW - 86400000, updatedAt: NOW - 86400000 }
const jepaWatch = { id: 'w:jepa', topic: '浙大孙俊涵「彻底解决 JEPA」的说法有没有新进展、同行怎么回应', sources: 'arXiv、X', condition: '有新的进展证据', frequency: 'daily', at: '09:00', enabled: true, origin: 'chat', createdAt: NOW - 86400000, updatedAt: NOW - 86400000, dshScheduleId: 'schedule-jepa-removed', dshScheduleTitle: 'JEPA 最新进展跟进' }
const otherWatch = { id: 'w:other', topic: '本地菜价每周观察', sources: '本地菜市场', condition: '涨价明显', frequency: 'weekly', weekday: 1, at: '09:00', enabled: true, origin: 'chat', createdAt: NOW - 86400000, updatedAt: NOW - 86400000 }
const weiqiWatch = { id: 'w:weiqi', topic: '围棋 AI 最新进展', sources: 'arXiv', condition: '有新变化', frequency: 'daily', at: '08:00', enabled: false, origin: 'chat', createdAt: NOW - 86400000, updatedAt: NOW - 86400000 }
const store2 = makeStore('store2'); store2.saveWatches({ items: [priceWatch, jepaWatch, otherWatch, weiqiWatch], updatedAt: NOW })

await ok('关注↔DSH 日程：匹配只认同主题（价格不误配 Skydive，JEPA 不误配），过期单次日程视为结束', () => {
  const s = readDshSchedules({ dshHome: HOME, now: NOW })
  assert.equal(s.ok, true); assert.equal(s.items.filter((x) => x.active).length, 3); assert.equal(s.items.filter((x) => !x.active).length, 1)
  const price = s.items.find((x) => x.id === 'schedule-price'), sky = s.items.find((x) => x.id === 'schedule-skydive')
  assert.equal(matchWatchSchedule(priceWatch, price).matched, true)
  assert.equal(matchWatchSchedule(priceWatch, sky).matched, false)
  assert.equal(matchWatchSchedule(jepaWatch, sky).matched, false)
  assert.equal(matchWatchSchedule(otherWatch, price).matched, false)
  assert.equal(matchWatchSchedule(weiqiWatch, s.items.find((x) => x.id === 'schedule-weiqi')).matched, true)
})

await ok('关注对账 apply：重复跟踪只提示不擅自取消价格关注；DSH 日程消失时自动同步暂停 watch；反向提示单独列出', () => {
  const rep = reconcileWatchSchedules({ store: store2, now: NOW, dshHome: HOME, apply: true })
  assert.equal(rep.ok, true); assert.equal(rep.scheduleBlind, false)
  assert.equal(rep.duplicates.length, 1); assert.equal(rep.duplicates[0].watchId, 'w:price'); assert.equal(rep.duplicates[0].scheduleId, 'schedule-price')
  assert.ok(rep.autoDisabled.some((x) => x.watchId === 'w:jepa')); assert.ok(rep.reverse.some((x) => x.watchId === 'w:weiqi'))
  const ws = store2.loadWatches().items
  const price = ws.find((w) => w.id === 'w:price'), jepa = ws.find((w) => w.id === 'w:jepa'), other = ws.find((w) => w.id === 'w:other')
  assert.equal(price.enabled, true, '重复只提示，等老板决定，不自动关价格')
  assert.equal(price.dshScheduleId, 'schedule-price'); assert.ok(price.dshScheduleTitle.includes('内存与SSD查价'))
  assert.equal(jepa.enabled, false, '原关联的 DSH 日程消失 → 自动同步暂停')
  assert.equal(jepa.scheduleSync.kind, 'auto_disabled'); assert.equal(jepa.scheduleSync.reason, 'schedule_gone')
  assert.equal(jepa.scheduleSync.scheduleId, 'schedule-jepa-removed'); assert.equal(jepa.dshScheduleId, '', '失效的日程关联要清掉，手动重新启用时不被同一旧关联反复暂停')
  assert.equal(other.dshScheduleId, undefined)
  const audits = store2.loadAudit(200)
  assert.ok(audits.some((a) => a.type === 'watch_auto_disabled_schedule_gone' && a.watchId === 'w:jepa'))
  const dupAudits = audits.filter((a) => a.type === 'watch_schedule_duplicate' && a.watchId === 'w:price')
  assert.equal(dupAudits.length, 1)
  const block = buildWatchScheduleBlock(rep)
  assert.ok(block.includes('同主题重复跟踪（1 对，未擅自取消）')); assert.ok(block.includes('建议：保留 DSH 日程作为权威口径'))
  assert.ok(block.includes('自动暂停的大总管关注')); assert.ok(block.includes('反向提醒'))
  assert.ok(watchScheduleShortNotice(rep).some((x) => x.includes('与 DSH 日程重复')))
  // 再跑一次：不重复审计、不重复自动暂停
  const rep2 = reconcileWatchSchedules({ store: store2, now: NOW + 1000, dshHome: HOME, apply: true })
  assert.equal(rep2.autoDisabled.length, 0); assert.equal(rep2.duplicates.length, 1)
  assert.equal(store2.loadAudit(200).filter((a) => a.type === 'watch_schedule_duplicate' && a.watchId === 'w:price').length, 1)
  // 老板手动重新启用已同步暂停的关注：没有匹配的 active 日程时保持启用，不被同一失效关联再次自动暂停
  const ws3 = store2.loadWatches(); const jw = ws3.items.find((w) => w.id === 'w:jepa'); jw.enabled = true; store2.saveWatches(ws3)
  const repRe = reconcileWatchSchedules({ store: store2, now: NOW + 2000, dshHome: HOME, apply: true })
  assert.equal(repRe.autoDisabled.length, 0); assert.equal(store2.loadWatches().items.find((w) => w.id === 'w:jepa').enabled, true)
})

await ok('关注对账 apply=false 只读不写（JEPA 场景对新 store 也只提示不同步改数据）；schedule.json 缺失报盲区不改 watch', () => {
  const store3 = makeStore('store3'); store3.saveWatches({ items: [jepaWatch], updatedAt: NOW })
  const rep = reconcileWatchSchedules({ store: store3, now: NOW, dshHome: HOME, apply: false })
  assert.ok(rep.autoDisabled.some((x) => x.watchId === 'w:jepa'))
  assert.equal(store3.loadWatches().items[0].enabled, true)
  const before = JSON.stringify(store3.loadWatches().items[0])
  const blind = reconcileWatchSchedules({ store: store3, now: NOW, dshHome: HOME, scheduleFile: path.join(ROOT, 'missing-schedule.json'), apply: true })
  assert.equal(blind.ok, false); assert.equal(blind.scheduleBlind, true)
  assert.equal(JSON.stringify(store3.loadWatches().items[0]), before)
  assert.ok(buildWatchScheduleBlock(blind).includes('DSH 日程读不到'))
})

// ── 真实执行健康 ────────────────────────────────────────────────────────────
await ok('执行健康：从 owner 会话 turn/end 统计 72h 真实成功/失败与原因，缺失日志报盲区', () => {
  const sum = summarizeTurnLog(ownerTurns.map((x) => JSON.stringify(x)).join('\n'), { now: NOW, sinceMs: NOW - 72 * 3600000 })
  assert.equal(sum.total, 15); assert.equal(sum.completed, 11); assert.equal(sum.failed, 4); assert.equal(sum.other, 0)
  assert.ok(Object.keys(sum.errors).some((k) => k.includes('429') || k.includes('QUOTA')))
  assert.ok(sum.lastFailure.at >= NOW - 3600000)
  const h = computeExecHealth({ store: store2, now: NOW, sessionId: 'session-owner', dshHome: HOME })
  assert.equal(h.available, true); assert.equal(h.turns.total, 15); assert.equal(h.turns.completed, 11); assert.equal(h.turns.failed, 4)
  assert.equal(h.todayTurns.total, 15, '72h 外的旧失败不计入窗口')
  assert.equal(h.turns.errors['QUOTA：429 QUOTA rate limit exceeded'] >= 1, true)
  const block = buildExecHealthBlock(h)
  assert.ok(block.includes('最近 72 小时：大总管会话共 15 轮，成功 11 轮、失败 4 轮'))
  assert.ok(block.includes('失败原因') && block.includes('429 QUOTA'))
  assert.ok(block.includes('最近一次失败'))
  assert.ok(block.includes('调度器最近 72h 触发'))
  assert.ok(block.includes('禁止只凭调度次数'))
  const miss = computeExecHealth({ store: store2, now: NOW, sessionId: 'session-not-exist', dshHome: HOME })
  assert.equal(miss.available, false)
  const mb = buildExecHealthBlock(miss)
  assert.ok(mb.includes('读不到') && mb.includes('不能自称'))
})

await ok('SELF-REVIEW 2026-12-29: latestTaskActivity 优先任务 sessionId/sessionKeys，不让无 insightId 的人工任务被误报停滞', () => {
  const meta = NOW - 2 * 3600000
  const ledger = { sessionMeta: { 'dsh:session-bound': { id: 'session-bound', agent: 'dsh', updatedAt: meta }, 'opencode:x': { id: 'x', agent: 'opencode', updatedAt: NOW }, 'dsh:session-y': { id: 'session-y', agent: 'dsh', cwd: 'D:/x', updatedAt: NOW - 3600000 } }, items: [{ id: 'wi:old', groups: ['dsh::D:/x'], recentAt: NOW - 30 * 3600000 }] }
  const task = { id: 't', status: 'doing', sessionId: 'session-bound', updatedAt: NOW - 10 * 3600000 }
  assert.equal(latestTaskActivity(task, null, ledger, task.updatedAt), meta)
  const taskByKey = { id: 't2', status: 'doing', sessionKeys: ['opencode:x'], updatedAt: NOW - 10 * 3600000 }
  assert.equal(latestTaskActivity(taskByKey, null, ledger, taskByKey.updatedAt), NOW)
  // 没有绑定会话时退回工作项（旧分组）再退回任务时间
  assert.equal(latestTaskActivity({ id: 't3', updatedAt: NOW - 10 * 3600000 }, { id: 'wi:old', groups: ['dsh::D:/x'] }, ledger, NOW - 10 * 3600000), NOW - 3600000)
  assert.equal(latestTaskActivity({ id: 't4', updatedAt: 12345 }, null, ledger, 12345), 12345)
})

// ── 旧结果不重报 ────────────────────────────────────────────────────────────
await ok('旧结果过滤：真实活动超过 24h 的 pending/首次摘要不再当新结果；旧通道测试不会第二轮再报', async () => {
  assert.equal(isFreshActivity(NOW - 1000, NOW), true); assert.equal(isFreshActivity(NOW - 25 * 3600000, NOW), false)
  const sessions = { 'hermes:local-old': { updatedAt: NOW - 3 * 86400000 }, 'dsh:session-fresh': { updatedAt: NOW - 3600000 } }
  const oldR = { key: 'hermes:local-old', task: '各助手回一句 OK 的通道测试，Hermes 这条线收不到请求', result: '旧通道测试结果' }
  const freshR = { key: 'dsh:session-fresh', task: '简历内容更新与投递准备', result: '六份新版简历已生成', updatedAt: NOW - 3600000 }
  const f = filterStaleNewResults([oldR, freshR], sessions, NOW)
  assert.equal(f.stale.length, 1); assert.equal(f.stale[0].key, 'hermes:local-old'); assert.equal(f.fresh.length, 1); assert.equal(f.fresh[0].key, 'dsh:session-fresh')
  // 隔离 engine：deliverInsightOutcome 只投递 fresh 并清掉旧 pending；第二轮不会重复旧结果
  const store4 = makeStore('store4')
  store4.saveWatches({ items: [{ id: 'w:keep', topic: '占位关注', sources: '本地', condition: '有变化', frequency: 'daily', at: '09:00', enabled: false, createdAt: NOW, updatedAt: NOW }], updatedAt: NOW })
  store4.saveLedger({ generatedAt: NOW, days: 7, lastScanAt: NOW, items: [], sessionMeta: {}, sessions, resultsSeen: {}, habits: {}, roster: {},
    newResults: [oldR, freshR], pendingResults: [oldR, freshR] })
  const prompts = []
  const ctx = { get(name) {
    if (name === 'sessionController') return { async prompt(req) { prompts.push(req); return { accepted: true } }, async create() { return { sessionId: 's' } }, async list() { return { items: [] } }, async state() { return { running: false, pendingInput: [] } } }
    if (name === 'credentials') return { async resolve() { return { value: '' } }, async describe() { return { configured: false } }, async set() {} }
    return undefined
  } }
  const eng = createEngine({ ctx, store: store4 })
  await eng.deliverInsightOutcome(store4.loadLedger(), NOW)
  const firstText = prompts.map((p) => JSON.stringify(p)).join('\n')
  assert.ok(firstText.includes('简历内容更新与投递准备'), '新结果照常投递')
  assert.equal(firstText.includes('各助手回一句 OK'), false, '旧通道测试不能出现在投递中')
  assert.ok(store4.loadAudit(300).some((a) => a.type === 'insight_results_stale_dropped' && a.count === 1))
  const after1 = store4.loadLedger()
  assert.equal(after1.pendingResults.some((r) => r.key === 'hermes:local-old'), false, '旧结果必须从 pendingResults 清掉')
  assert.equal(after1.newResults.some((r) => r.key === 'hermes:local-old'), false)
  await eng.deliverInsightOutcome(after1, NOW + 60000)
  const secondText = prompts.slice(1).map((p) => JSON.stringify(p)).join('\n')
  assert.equal(secondText.includes('各助手回一句 OK'), false, '第二轮也不得再报旧结果')
  const finalLg = store4.loadLedger()
  assert.equal((finalLg.pendingResults || []).some((r) => r.key === 'hermes:local-old'), false, '交付后的 pending 不再保留旧结果')
  assert.equal((finalLg.newResults || []).some((r) => r.key === 'hermes:local-old'), false)
})

// ── E6/E2 引擎集成（真实 tick 路径）──────────────────────────────────────────
function makeCtx(promptSink) {
  return { get(name) {
    if (name === 'sessionController') return { async prompt(req) { promptSink.push(req); return { accepted: true } }, async create() { return { sessionId: 'created' } }, async list() { return { items: [] } }, async state() { return { running: false, pendingInput: [] } } }
    if (name === 'credentials') return { async resolve() { return { value: '' } }, async describe() { return { configured: false } }, async set() {} }
    return undefined
  } }
}
await ok('E6 合并巡检：每轮运行会话发现（独立于 LLM 摘要），审计 session_discovery、投递新会话证据并落基线；第二轮不重复', async () => {
  const store5 = makeStore('store5')
  store5.saveWatches({ items: [JSON.parse(JSON.stringify(priceWatch)), JSON.parse(JSON.stringify(jepaWatch))], updatedAt: NOW })
  store5.saveState({ ...store5.loadState(), onboardingStage: 'ready' })
  const prompts = []
  const eng = createEngine({ ctx: makeCtx(prompts), store: store5 })
  const e6 = { id: 'E6', name: '任务与会话巡检', kind: 'task', params: { watch: 'all', checks: { discovery: true, pending: false, jobs: false, board: false, progress: false } }, action: 'A1', level: 'L1', enabled: true }
  const r = await eng.runTrigger(e6, { manual: true, now: NOW })
  assert.ok(r.summary.includes('任务与会话巡检') && r.summary.includes('会话发现'))
  const audits = store5.loadAudit(400)
  const sd = audits.find((a) => a.type === 'session_discovery')
  assert.ok(sd, '必须有可审计的 session_discovery'); assert.equal(sd.sources.find((s) => s.agent === 'dsh').workspaces, 2)
  assert.ok(sd.today >= 2); assert.ok(sd.unlinked.length >= 1); assert.ok(sd.blindSpots.some((x) => x.includes('opencode')))
  assert.ok(sd.candidates >= 1 && sd.added >= 1)
  assert.ok(store5.loadState().sessionDiscovery.sessions['dsh:session-resume'], '发现基线要落 state')
  const evs = store5.loadEvents()
  assert.ok(evs.some((e) => String(e.dedupeKey || '').startsWith('sess-disc:') && /简历|PPT/.test(e.title)))
  assert.ok(prompts.some((p) => JSON.stringify(p).includes('新会话') && JSON.stringify(p).includes('简历内容更新与投递准备')))
  // 关注对账在 E6 生效：JEPA 自动同步暂停、价格只标记重复并链接 DSH 日程、不擅自取消
  const ws = store5.loadWatches().items
  assert.equal(ws.find((w) => w.id === 'w:jepa').enabled, false)
  assert.equal(ws.find((w) => w.id === 'w:price').enabled, true)
  assert.equal(ws.find((w) => w.id === 'w:price').dshScheduleId, 'schedule-price')
  assert.ok(store5.loadAudit(500).some((a) => a.type === 'watch_auto_disabled_schedule_gone'))
  // 第二轮同一时间附近：不重复候选/不重复投递
  const promptCount = prompts.length
  const r2 = await eng.runTrigger(e6, { manual: true, now: NOW + 60000 })
  assert.ok(r2.summary.includes('会话发现'))
  const sd2 = store5.loadAudit(800).filter((a) => a.type === 'session_discovery')[0]
  assert.equal(sd2.added, 0, '无新变化时不新增候选')
  assert.equal(prompts.filter((p) => JSON.stringify(p).includes('新会话') && JSON.stringify(p).includes('简历内容更新与投递准备')).length, 1, '同一会话不反复通知')
  void promptCount
})

await ok('E2 心跳固定输入：执行健康真实数字 + 今日会话发现清单（含盲区/未关联要求）+ 关注↔日程对账提示', async () => {
  const store5 = makeStore('store5')
  // 复用上一测试的引擎/磁盘状态不方便（独立 store 重新造），这里直接新建并先跑一次 E6 建好发现基线
  store5.saveWatches({ items: [JSON.parse(JSON.stringify(priceWatch)), JSON.parse(JSON.stringify(jepaWatch))], updatedAt: NOW })
  const prompts = []
  const eng = createEngine({ ctx: makeCtx(prompts), store: store5 })
  const e6 = { id: 'E6', name: '任务与会话巡检', kind: 'task', params: { watch: 'all', checks: { discovery: true, pending: false, jobs: false, board: false, progress: false } }, action: 'A1', level: 'L1', enabled: true }
  await eng.runTrigger(e6, { manual: true, now: NOW })
  prompts.length = 0
  const e2 = { id: 'E2', name: '每天主动巡检', kind: 'schedule', params: { patrol: true }, action: 'A1', level: 'L1', enabled: true }
  const r = await eng.runTrigger(e2, { manual: true, now: NOW + 120000 })
  assert.ok(r.summary || r.ok !== false)
  const text = prompts.map((p) => JSON.stringify(p)).join('\n')
  assert.ok(text.includes('【执行健康 · 实测'), 'E2 必须附真实执行健康块')
  assert.ok(text.includes('最近 72 小时：大总管会话共 15 轮，成功 11 轮、失败 4 轮'))
  assert.ok(text.includes('429 QUOTA') && text.includes('禁止只凭调度次数'))
  assert.ok(text.includes('【今日新会话 / 变更会话 · 必须逐项核实'))
  assert.ok(text.includes('扫描日期：2026-12-29'))
  assert.ok(text.includes('未关联任务') && text.includes('简历内容更新与投递准备') && text.includes('项目进度汇报PPT修订'))
  assert.ok(text.includes('禁止在没有枚举证据的情况下说“没有新任务”'))
  assert.ok(text.includes('【关注 ↔ DSH 日程对账'))
  assert.ok(text.includes('同主题重复跟踪（1 对，未擅自取消）') && text.includes('内存与SSD查价'))
  const ex = store5.loadAudit(900).find((a) => a.type === 'exec_health')
  assert.ok(ex && ex.available === true && ex.total === 15 && ex.failed === 4)
  assert.equal(store5.loadState().sessionDiscovery.sessions['dsh:session-resume'] != null, true)
})

await ok('SELF-REVIEW 2026-12-30: scanSchedules 一次性已结束/已送达不误报过期；未送达一次性仍提醒；重复日程保持原逻辑', () => {
  const now = Date.parse('2026-12-30T17:50:00+08:00')
  const oldAt = '2026-12-30T09:32:00.000Z' // 15 分钟前以上（17:32 +08）
  const soonAt = '2026-12-30T10:15:00.000Z' // 25 分钟后
  const tmpHome = fs.mkdtempSync(path.join(ROOT, 'sched-home-'))
  const oldHome = process.env.DSH_HOME
  fs.mkdirSync(path.join(tmpHome, 'storages'), { recursive: true })
  const oneTime = (id, extra = {}) => ({ record: { id, title: '任务 ' + id, kind: 'rrule', rrule: `DTSTART;TZID=Asia/Shanghai:20261230T173200\nRRULE:FREQ=DAILY;COUNT=1`, scheduledAt: oldAt }, status: 'active', ...extra })
  const recurring = (id, scheduledAt, extra = {}) => ({ record: { id, title: '重复 ' + id, kind: 'rrule', rrule: `DTSTART;TZID=Asia/Shanghai:20261217T100000\nRRULE:FREQ=DAILY`, scheduledAt }, status: 'active', ...extra })
  const delivery = { scheduledAt: oldAt, deliveredAt: '2026-12-30T09:32:00.188Z', messageId: 'msg-1' }
  const tasks = {
    endedDelivered: oneTime('s-ended', { status: 'ended', lastDelivery: delivery, deliveryHistory: { records: [delivery] } }),
    endedOnly: oneTime('s-ended-only', { status: 'ended' }),
    deliveredStatusActive: oneTime('s-delivered', { status: 'active', lastDelivery: delivery }),
    historyOnly: oneTime('s-history', { status: 'active', deliveryHistory: { records: [delivery] } }),
    missed: oneTime('s-missed', { status: 'active' }),
    wrongOccurrenceDelivery: oneTime('s-wrong-delivery', { status: 'active', lastDelivery: { ...delivery, scheduledAt: '2026-12-29T09:32:00.000Z' } }),
    recurringOld: recurring('s-recurring-old', oldAt, { status: 'active', lastDelivery: delivery }),
    recurringSoon: recurring('s-recurring-soon', soonAt),
  }
  fs.writeFileSync(path.join(tmpHome, 'storages', 'schedule.json'), JSON.stringify({ unit: { name: 'schedule', version: 1 }, tables: { tasks } }), 'utf8')
  try {
    process.env.DSH_HOME = tmpHome
    assert.equal(isRecurringSchedule(tasks.endedDelivered.record), false)
    assert.equal(isRecurringSchedule(tasks.recurringOld.record), true)
    assert.equal(completedOneTimeSchedule(tasks.endedDelivered, tasks.endedDelivered.record), true)
    assert.equal(completedOneTimeSchedule(tasks.endedOnly, tasks.endedOnly.record), true)
    assert.equal(completedOneTimeSchedule(tasks.deliveredStatusActive, tasks.deliveredStatusActive.record), true)
    assert.equal(completedOneTimeSchedule(tasks.historyOnly, tasks.historyOnly.record), true)
    assert.equal(completedOneTimeSchedule(tasks.missed, tasks.missed.record), false)
    assert.equal(completedOneTimeSchedule(tasks.recurringOld, tasks.recurringOld.record), false, 'recurring uses old logic')
    const out = scanSchedules(now)
    const ids = new Set(out.map((x) => x.id))
    const overdueId = (id) => hashId('sched-overdue', `${id}:${oldAt}`)
    const soonId = (id) => hashId('sched-soon', `${id}:${soonAt}`)
    for (const id of ['s-ended', 's-ended-only', 's-delivered', 's-history']) {
      assert.equal(ids.has(overdueId(id)), false, `${id} 已结束/已送达不得生成过期事件`)
      assert.equal(out.some((x) => x.title.includes(id)), false)
    }
    assert.ok(ids.has(overdueId('s-missed')), '未送达的一次性任务过期仍提醒')
    assert.ok(ids.has(overdueId('s-wrong-delivery')), '别的 occurrence 的送达记录不能掩盖本次未送达')
    assert.ok(ids.has(overdueId('s-recurring-old')), '重复日程保持原有过期提醒逻辑（不因 lastDelivery 被误抑制）')
    assert.ok(ids.has(soonId('s-recurring-soon')), '重复日程未来 60 分钟内仍提示即将执行')
    assert.equal(out.some((x) => String(x.title).includes('s-ended')), false)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    try { fs.rmSync(tmpHome, { recursive: true, force: true }) } catch { /* self-created temp */ }
  }
})

try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch { /* ignore */ }
console.log(`\n${passed} discovery checks passed`)
