import './isolate-env.mjs'
// 巡检告警辅助回归：opencode 连续失败聚合、旧事件自动归档、关注查看任务超时未回写提醒。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createEngine } from '../lib/engine.js'
import { scanDshFailedSessions, scanHermesFailedSessions, hermesEndFailureKind } from '../lib/sources.js'
import {
  buildOpencodeFailureAlert, buildAgentFailureAlerts, pruneDeliveredEvents, buildWatchTimeoutAlerts,
  OPENCODE_FAIL_WINDOW_MS, EVENT_AUTO_ARCHIVE_MS, WATCH_CHECK_TIMEOUT_MS,
} from '../lib/alerts.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok -', name) }
  catch (e) { console.error('FAIL -', name, '\n ', e?.stack || e); process.exitCode = 1 }
}
const NOW = new Date(2026, 11, 28, 21, 30, 0).getTime()
const MIN = 60000
function localToday() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

await ok('opencode: 3 recent failed sessions aggregate into one no-judge alert; old/idle/fewer/last-alerted do not', () => {
  const fail = (id, ageMs) => ({ id: 'oc-failed:' + id, title: 'opencode 会话失败：' + id, summary: '目录 D:/p · 2026/12/28 21:00:00', source: 'opencode', createdAt: NOW - ageMs, score: 2.3 })
  const idle = { id: 'oc-idle:x', title: 'opencode 会话未收尾：x', summary: '目录 D:/p', source: 'opencode', createdAt: NOW - 1000, score: 2 }
  assert.equal(buildOpencodeFailureAlert([fail('a', 1 * MIN), fail('b', 2 * MIN), idle], { now: NOW }), null, 'only 2 failures → no aggregate')
  const items = [fail('a', 1 * MIN), fail('b', 2 * MIN), fail('c', 3 * MIN), idle, { ...fail('d', 45 * MIN), source: 'opencode' }]
  const a = buildOpencodeFailureAlert(items, { now: NOW })
  assert.ok(a, 'three failures within 30 min → alert')
  assert.equal(a.noJudge, true, 'aggregate alert bypasses per-item LLM noise filter')
  assert.equal(a.meta.count, 3, 'old failure outside window and idle session are not counted')
  assert.match(a.title, /opencode 连续会话失败（3 个）/)
  assert.match(a.summary, /额度不足|网络|服务异常/)
  assert.ok(a.summary.includes('a') && a.summary.includes('b') && a.summary.includes('c'))
  assert.equal(a.score >= 4.5, true)
  assert.equal(a.createdAt, NOW)
  const again = buildOpencodeFailureAlert(items, { now: NOW + 1000 })
  assert.equal(again.id, a.id, 'same failure set gives stable dedupe id')
  assert.equal(buildOpencodeFailureAlert(items, { now: NOW + 5 * MIN, lastAlertAt: NOW }), null, 'cooldown suppresses repeat within 30 min')
  const later = NOW + 31 * MIN
  const freshFails = ['x', 'y', 'z'].map((id, i) => ({ id: 'oc-failed:later-' + id, title: 'opencode 会话失败：' + id, summary: '目录 D:/p', source: 'opencode', createdAt: later - (i + 1) * MIN, score: 2.3 }))
  assert.ok(buildOpencodeFailureAlert(freshFails, { now: later, lastAlertAt: NOW }), 'after cooldown a new alert is possible')
  const newer = [...items, fail('e', 1000), fail('f', 2000), fail('g', 3000), fail('h', 4000), fail('i', 5000)]
  assert.notEqual(buildOpencodeFailureAlert(newer, { now: NOW }).id, a.id, 'different failure set yields a new aggregate id')
  assert.equal(OPENCODE_FAIL_WINDOW_MS, 30 * MIN)
})

await ok('old delivered unconfirmed events are auto-archived, while pending/undelivered/recent/failed-delivery events are kept', () => {
  const ev = (id, patch) => ({ id, dedupeKey: id, action: 'A1', status: 'new', delivered: true, foundAt: NOW - 25 * 3600000, ...patch })
  const events = [
    ev('old-delivered', {}),
    ev('just-under-24h', { foundAt: NOW - (EVENT_AUTO_ARCHIVE_MS - 1000) }),
    ev('old-but-awaiting', { status: 'awaiting_confirm' }),
    ev('old-undelivered', { delivered: false }),
    ev('old-delivery-error', { deliveryError: 'session failed' }),
    ev('old-A0', { action: 'A0' }),
    ev('old-dismissed', { status: 'dismissed' }),
  ]
  const r = pruneDeliveredEvents(events, { now: NOW })
  assert.deepEqual(r.removedIds, ['old-delivered'])
  assert.equal(r.events.length, 6)
  assert.ok(r.events.some((e) => e.id === 'old-but-awaiting'), 'awaiting_confirm still needs owner action')
  assert.ok(r.events.some((e) => e.id === 'old-undelivered'), 'undelivered events keep retrying')
  assert.ok(r.events.some((e) => e.id === 'old-delivery-error'), 'failed delivery is not silently archived')
  // 已归档 event id 由审计强制再归档（清理旧版本留下的“复活”存量），不误伤其它近期事件
  const forced = pruneDeliveredEvents(events, { now: NOW, forceIds: ['just-under-24h', 'old-but-awaiting'] })
  assert.ok(forced.removedIds.includes('just-under-24h'))
  assert.ok(forced.removedIds.includes('old-delivered'))
  assert.ok(!forced.removedIds.includes('old-but-awaiting'), 'forceIds still respects awaiting_confirm protection')
  assert.equal(EVENT_AUTO_ARCHIVE_MS, 24 * 3600000)
})

await ok('watch-check task over 24h without a record produces one reminder; recent/done/recorded/notified tasks are skipped', () => {
  const watches = [
    { id: 'w:stale', topic: '价格观察', lastQueuedAt: NOW - 26 * 3600000 },
    { id: 'w:recorded', topic: '已回写', lastQueuedAt: NOW - 26 * 3600000, lastCheckedAt: NOW - 20 * 3600000 },
    { id: 'w:recent', topic: '新队列', lastQueuedAt: NOW - 2 * 3600000 },
  ]
  const mk = (id, watchId, createdAt, patch = {}) => ({ id, title: '查看：' + watchId, source: 'watch-check', status: 'doing', watchId, createdAt, updatedAt: NOW, ...patch })
  const tasks = [
    mk('task-watch-stale', 'w:stale', NOW - 26 * 3600000),
    mk('task-watch-recorded', 'w:recorded', NOW - 26 * 3600000),
    mk('task-watch-recent', 'w:recent', NOW - 2 * 3600000),
    mk('task-watch-done', 'w:stale', NOW - 26 * 3600000, { status: 'done' }),
    mk('task-watch-archived', 'w:stale', NOW - 26 * 3600000, { archived: true }),
    mk('task-watch-notified', 'w:stale', NOW - 26 * 3600000, { watchTimeoutNotifiedAt: NOW - 1000 }),
    mk('task-other', 'w:stale', NOW - 26 * 3600000, { source: 'insight' }),
  ]
  const alerts = buildWatchTimeoutAlerts(tasks, watches, { now: NOW })
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].taskId, 'task-watch-stale')
  assert.equal(alerts[0].noJudge, true)
  assert.match(alerts[0].title, /关注查看超时未回写：价格观察/)
  assert.match(alerts[0].summary, /超过 26 小时仍未回写/)
  assert.ok(alerts[0].summary.includes('dazongguan_watch action=record'))
  assert.equal(alerts[0].meta.ageHours, 26)
  assert.equal(WATCH_CHECK_TIMEOUT_MS, 24 * 3600000)
  // 有记录但任务没归档的（lastCheckedAt 晚于创建）不算未回写
  assert.equal(buildWatchTimeoutAlerts([mk('t', 'w:recorded', NOW - 26 * 3600000)], watches, { now: NOW }).length, 0)
})

await ok('engine tick auto-archives old delivered events and writes an audit record', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-alerts-'))
  try {
    const st = createStore(d)
    const cf = {
      get(name) {
        if (name === 'sessionController') return { async prompt() { return { accepted: true } }, async create() { return { sessionId: 's' } }, async list() { return { items: [] } }, async state() { return { running: false, pendingInput: [] } } }
        return undefined
      },
    }
    const en = createEngine({ ctx: cf, store: st })
    const s = st.loadSettings()
    s.enabled = true; s.onboardingDone = true; s.onboardingStage = 'ready'; s.channels.sessionId = 's'; s.channels.windowsToast = false
    s.llm = { ...s.llm, enabled: false }
    s.maintenance = { enabled: false, at: '04:00', insight: false, experience: false, discovery: false }
    s.discovery = { enabled: false, hours: 24, mode: 'ask' }
    st.saveSettings(s); st.saveTriggers([])
    st.saveEvents([
      { id: 'ev-old-1', dedupeKey: 'k1', title: '旧投递未确认', action: 'A1', status: 'new', delivered: true, foundAt: Date.now() - 30 * 3600000, createdAt: Date.now() - 30 * 3600000 },
      { id: 'ev-old-2', dedupeKey: 'k2', title: '旧待确认', action: 'A1', status: 'awaiting_confirm', delivered: true, foundAt: Date.now() - 30 * 3600000, createdAt: Date.now() - 30 * 3600000 },
      { id: 'ev-new', dedupeKey: 'k3', title: '刚投递', action: 'A1', status: 'new', delivered: true, foundAt: Date.now() - 1000, createdAt: Date.now() - 1000 },
    ])
    // 不受真实凌晨 03:00–03:59 盘点窗口影响：标记今天盘点已完成，让 tick 跑正常巡检路径。
    st.saveState({ ...st.loadState(), nightlyReconcile: { date: localToday(), status: 'done' } })
    await en.tick()
    const evs = st.loadEvents().map((e) => e.id).sort()
    assert.deepEqual(evs, ['ev-new', 'ev-old-2'])
    const a = st.loadAudit(50).find((x) => x.type === 'events_auto_archived')
    assert.ok(a && a.count === 1 && a.ids.includes('ev-old-1'))
    assert.ok(st.loadState().archivedEventKeys && st.loadState().archivedEventKeys.k1, 'archived dedupeKey remembered so repeat scanners do not re-add it')
    assert.ok(st.loadState().archivedEventIds && st.loadState().archivedEventIds['ev-old-1'], 'archived event id remembered so a re-ingested stale event is force-archived again')
    // 模拟旧版本/扫描器把同 id 的近期事件重新入箱：下一次 tick 应自动再次归档（不必等 24h，也不必重读审计）
    st.saveEvents([...st.loadEvents(), { id: 'ev-old-1', dedupeKey: 'k1', title: '复活的旧提醒', action: 'A1', status: 'new', delivered: true, foundAt: Date.now(), createdAt: Date.now() }])
    await en.tick()
    assert.ok(!st.loadEvents().some((e) => e.id === 'ev-old-1'), 'resurrected archived event is cleaned up on the next tick')
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

await ok('any agent: failures are grouped per agent (never mixed) and cooldown is tracked per agent', () => {
  const mk = (agent, label, id, ageMs, extra = {}) => ({ id: `${agent}:${id}`, title: `${label} 会话失败：${id}`, summary: '目录 D:/proj · 2026/12/28 21:00:00', source: agent, createdAt: NOW - ageMs, score: 2.4, meta: { sessionFailed: true, agent, sessionId: id, reason: 'error' }, ...extra })
  const items = [
    mk('opencode', 'opencode', 'o1', 60000), mk('opencode', 'opencode', 'o2', 120000), mk('opencode', 'opencode', 'o3', 180000),
    mk('dsh', 'DSH', 'd1', 65000), mk('dsh', 'DSH', 'd2', 125000), mk('dsh', 'DSH', 'd3', 185000),
    // 同一会话 d1 在窗口内又报错一次（不同事件 id、同 sessionId）：仍只算 1 个失败会话，不会把 3 个会话放大成 4 个
    { ...mk('dsh', 'DSH', 'd1-again', 1000), meta: { sessionFailed: true, agent: 'dsh', sessionId: 'd1', reason: 'error' } },
    mk('hermes', 'Hermes', 'h1', 70000), mk('hermes', 'Hermes', 'h2', 130000),
    { id: 'plain-title-from-other', title: 'DSH 会话失败：not flagged', summary: '', source: 'unknown', createdAt: NOW - 1000 },
  ]
  const alerts = buildAgentFailureAlerts(items, { now: NOW })
  assert.deepEqual(alerts.map((a) => a.meta.agent).sort(), ['dsh', 'opencode'], 'hermes only has 2; unflagged non-opencode title is ignored')
  for (const a of alerts) {
    assert.equal(a.meta.count, 3)
    assert.equal(a.noJudge, true)
    assert.match(a.title, /连续会话失败（3 个）/)
    assert.deepEqual([...a.meta.sessionIds].sort(), a.meta.agent === 'dsh' ? ['d1', 'd2', 'd3'] : ['o1', 'o2', 'o3'], 'counts unique sessions (d1-again shares sessionId d1), not repeated errors')
  }
  assert.match(alerts.find((a) => a.meta.agent === 'dsh').title, /^DSH 连续会话失败/)
  const onlyOpen = buildAgentFailureAlerts(items, { now: NOW, lastAlertAt: { dsh: NOW - 1000, opencode: NOW - 1000 } })
  assert.equal(onlyOpen.length, 0, 'both agents inside per-agent cooldown → no alerts')
  const oneCooling = buildAgentFailureAlerts(items, { now: NOW, lastAlertAt: { dsh: NOW - 1000, opencode: NOW - 31 * MIN } })
  assert.deepEqual(oneCooling.map((a) => a.meta.agent), ['opencode'], 'cooling dsh does not suppress opencode')
  const later = NOW + 31 * MIN
  const fresh = ['opencode', 'dsh', 'hermes'].map((agent) => [1, 2, 3].map((i) => ({ ...mk(agent, agent === 'dsh' ? 'DSH' : agent === 'hermes' ? 'Hermes' : 'opencode', agent + '-later-' + i, 60000 * i), createdAt: later - 60000 * i }))).flat()
  assert.deepEqual(buildAgentFailureAlerts(fresh, { now: later, lastAlertAt: { opencode: NOW, dsh: NOW, hermes: NOW } }).map((a) => a.meta.agent).sort(), ['dsh', 'hermes', 'opencode'], 'after cooldown each agent alerts independently')
})

await ok('DSH session scanner: only final turn/end reason=error counts; completed/aborted are not failures; cached reads still return the item', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-dshfail-'))
  try {
    const ws = path.join(d, 'ws1'); fs.mkdirSync(ws)
    const mkLog = (sid, title, lastKind, t) => {
      const dir = path.join(ws, sid); fs.mkdirSync(dir)
      const lines = [
        JSON.stringify({ type: 'session', id: sid, cwd: 'D:/proj', createdAt: t - 10000 }),
        JSON.stringify({ type: 'session/title', data: { title } }),
        JSON.stringify({ type: 'turn/end', time: t - 5000, data: { reason: { kind: 'completed' } } }),
        JSON.stringify({ type: 'turn/end', time: t, data: { reason: { kind: lastKind } } }),
      ]
      fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), lines.join('\n') + '\n')
    }
    mkLog('s-bad', '编译失败任务', 'error', NOW - 2 * MIN)
    mkLog('s-ok', '正常完成', 'completed', NOW - 2 * MIN)
    mkLog('s-abort', '用户取消', 'aborted', NOW - 2 * MIN)
    mkLog('s-max', '超长输出', 'max-tokens', NOW - 2 * MIN)
    const items = scanDshFailedSessions(NOW, 1, { root: d })
    assert.equal(items.length, 1)
    assert.equal(items[0].source, 'dsh')
    assert.equal(items[0].title, 'DSH 会话失败：编译失败任务')
    assert.equal(items[0].meta.sessionFailed, true)
    assert.equal(items[0].meta.agent, 'dsh')
    assert.equal(items[0].meta.reason, 'error')
    assert.equal(items[0].createdAt, NOW - 2 * MIN)
    assert.match(items[0].summary, /结束原因 error/)
    const again = scanDshFailedSessions(NOW + 1000, 1, { root: d })
    assert.equal(again.length, 1, 'second read from mtime/size cache still returns item')
    assert.equal(again[0].id, items[0].id)
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

await ok('Hermes scanner: failure/abnormal end reasons count; normal close and archived sessions do not; generic aggregator combines scanned hermes failures', async () => {
  assert.equal(hermesEndFailureKind('cli_close'), '')
  assert.equal(hermesEndFailureKind('agent_close'), '')
  assert.equal(hermesEndFailureKind('ws_orphan_reap'), 'abnormal_end')
  assert.equal(hermesEndFailureKind('startup_orphan_reap'), 'abnormal_end')
  assert.equal(hermesEndFailureKind('provider_error'), 'failed')
  assert.equal(hermesEndFailureKind('request_timeout'), 'failed')
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-hermesfail-'))
  try {
    const p = path.join(d, 'state.db')
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(p)
    db.exec('create table sessions (id text, title text, display_name text, cwd text, started_at real, ended_at real, end_reason text, last_activity_at real, archived integer, auto_archived integer)')
    const ins = db.prepare('insert into sessions (id,title,display_name,cwd,started_at,ended_at,end_reason,last_activity_at,archived,auto_archived) values (?,?,?,?,?,?,?,?,?,?)')
    const sec = (msAgo) => (NOW - msAgo) / 1000
    ins.run('h1', '日报任务', '', 'D:/h', sec(300000), sec(60000), 'provider_error', sec(60000), 0, 0)
    ins.run('h2', '', '飞书会话', 'D:/h', sec(300000), sec(120000), 'ws_orphan_reap', sec(120000), 0, 0)
    ins.run('h3', '行情查询', '', 'D:/h', sec(300000), sec(180000), 'request_timeout', sec(180000), 0, 0)
    ins.run('h4', '正常关闭', '', 'D:/h', sec(300000), sec(30000), 'cli_close', sec(30000), 0, 0)
    ins.run('h5', '已归档失败', '', 'D:/h', sec(300000), sec(60000), 'provider_error', sec(60000), 1, 0)
    db.close()
    const items = await scanHermesFailedSessions(NOW, 1, { dbPath: p })
    assert.equal(items.length, 3)
    assert.ok(items.every((x) => x.meta.sessionFailed === true && x.meta.agent === 'hermes' && x.source === 'hermes'))
    assert.ok(items.some((x) => x.title === 'Hermes 会话失败：日报任务' && x.meta.reason === 'provider_error'))
    assert.ok(items.some((x) => x.title === 'Hermes 会话失败：飞书会话' && x.meta.reason === 'ws_orphan_reap'))
    const alerts = buildAgentFailureAlerts(items, { now: NOW })
    assert.equal(alerts.length, 1)
    assert.equal(alerts[0].meta.agent, 'hermes')
    assert.equal(alerts[0].meta.count, 3)
    assert.match(alerts[0].title, /^Hermes 连续会话失败（3 个）/)
    assert.match(alerts[0].summary, /provider_error|ws_orphan_reap|request_timeout/)
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

await ok('engine end-to-end: single DSH failures stay out of ingest; 3 failures create one aggregate event; failed delivery does not consume cooldown and retries on next round', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-alert-e2e-'))
  const prevEnv = { DSH_HOME: process.env.DSH_HOME, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, LOCALAPPDATA: process.env.LOCALAPPDATA }
  try {
    const dshHome = path.join(root, 'dshhome')
    const base = path.join(dshHome, 'sessions', 'ws1')
    fs.mkdirSync(base, { recursive: true })
    const NOW = Date.now()
    const addFailSession = (sid, title, ageMs = 2 * MIN) => {
      const dir = path.join(base, sid); fs.mkdirSync(dir, { recursive: true })
      const lines = [
        JSON.stringify({ type: 'session', id: sid, cwd: 'D:/proj', createdAt: NOW - 600000 }),
        JSON.stringify({ type: 'session/title', data: { title } }),
        JSON.stringify({ type: 'turn/end', time: NOW - ageMs, data: { reason: { kind: 'error' } } }),
      ]
      fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), lines.join('\n') + '\n')
    }
    addFailSession('s-e2e-1', '失败会话一')
    addFailSession('s-e2e-2', '失败会话二')
    process.env.DSH_HOME = dshHome
    process.env.USERPROFILE = path.join(root, 'user'); process.env.HOME = path.join(root, 'user')
    process.env.LOCALAPPDATA = path.join(root, 'localappdata')
    const st = createStore(path.join(root, 'data'))
    let llmCalls = 0
    const fakeLlm = { async *stream() { llmCalls += 1; yield { type: 'text-delta', text: '{}' }; yield { type: 'finish', reason: { kind: 'stop' } } } }
    let promptFail = false; let promptCalls = 0
    const sc = {
      commands: { async prompt() { promptCalls += 1; if (promptFail) throw new Error('owner session busy'); return { accepted: true } } },
      async list() { return { items: [] } }, async state() { return { running: false, pendingInput: [] } }, async create() { return { sessionId: 's' } },
    }
    const cf = { get(name) { if (name === 'llm') return fakeLlm; if (name === 'sessionController') return sc; return undefined } }
    const en = createEngine({ ctx: cf, store: st })
    const s = st.loadSettings()
    s.enabled = true; s.onboardingDone = true; s.onboardingStage = 'ready'; s.channels.sessionId = 's'; s.channels.windowsToast = false
    s.llm = { ...s.llm, enabled: true, provider: 'fake', model: 'fake' }
    s.maintenance = { enabled: false, at: '04:00', insight: false, experience: false, discovery: false }
    s.discovery = { enabled: false, hours: 24, mode: 'ask' }
    s.experience = { ...s.experience, enabled: false, read: false }
    st.saveSettings(s)
    st.saveTriggers([{ id: 't-pending-e2e', name: '失败聚合端到端', kind: 'task', schedule: { type: 'interval', minutes: 5 }, params: { watch: 'pending' }, action: 'A1', level: 'L1', enabled: true, builtin: false, cooldownMinutes: 5 }])
    // 2 个失败（未达阈值）：不生成单条事件、不调用 LLM judge、不投递
    await en.runAllNow()
    assert.equal(st.loadEvents().length, 0, 'below threshold: no individual failure event enters the inbox')
    assert.equal(llmCalls, 0, 'single failure candidates are not sent to llm.judge')
    assert.equal(promptCalls, 0)
    // 第 3 个失败 → 聚合告警入箱；这次投递失败
    addFailSession('s-e2e-3', '失败会话三')
    promptFail = true
    await en.runAllNow()
    let evs = st.loadEvents()
    assert.equal(evs.length, 1, '3 failures in 30min → exactly one aggregate event')
    assert.match(evs[0].title, /^DSH 连续会话失败（3 个）$/)
    assert.equal(evs[0].dedupeKey.startsWith('agent-fail-cluster:'), true)
    assert.notEqual(evs[0].delivered, true, 'delivery failed this round')
    assert.equal((st.loadState().agentFailAlertAt || {}).dsh, undefined, 'failed delivery must not consume the 30-minute cooldown')
    assert.ok(st.loadAudit(80).some((a) => a.type === 'deliver_error'))
    assert.ok(st.loadAudit(80).some((a) => a.type === 'agent_failure_alert' && a.agent === 'dsh' && a.count === 3))
    assert.equal(llmCalls, 0, 'aggregate noJudge also bypasses llm.judge')
    // 下一轮投递恢复：重试同一条事件、不重复入箱，成功后写入冷却
    promptFail = false
    const beforePrompt = promptCalls
    await en.runAllNow()
    evs = st.loadEvents()
    assert.equal(evs.length, 1, 'retry must not create a second aggregate event')
    assert.equal(evs[0].delivered, true, 'pending aggregate event delivered on retry')
    assert.ok(promptCalls > beforePrompt)
    assert.ok(st.loadState().agentFailAlertAt.dsh > 0, 'cooldown recorded after successful delivery')
    // 再跑一轮：事件仍只有 1 条，不重复审计 agent_failure_alert
    await en.runAllNow()
    assert.equal(st.loadEvents().length, 1)
    assert.equal(st.loadAudit(200).filter((a) => a.type === 'agent_failure_alert').length, 1)
    // 关注查看任务超 24h 未回写：提醒事件入箱后才标 watchTimeoutNotifiedAt，且只提醒一次
    st.saveWatches({ version: 1, seeded: true, items: [{ id: 'w-e2e', topic: '关注超时测试', enabled: true, lastQueuedAt: NOW - 26 * 3600000 }] })
    st.saveTasks([{ id: 'task-watch-e2e', title: '查看：关注超时测试', source: 'watch-check', watchId: 'w-e2e', status: 'doing', createdAt: NOW - 26 * 3600000, updatedAt: NOW - 26 * 3600000 }])
    await en.runAllNow()
    evs = st.loadEvents()
    assert.equal(evs.length, 2, 'watch timeout reminder event added alongside the failure aggregate')
    assert.ok(evs.some((e) => /^关注查看超时未回写：/.test(e.title)))
    const wt = st.loadTasks().find((t) => t.id === 'task-watch-e2e')
    assert.ok(wt.watchTimeoutNotifiedAt > 0, 'marked only after its reminder event was added')
    assert.ok(st.loadAudit(200).some((a) => a.type === 'watch_timeout_reminder' && a.taskId === 'task-watch-e2e'))
    await en.runAllNow()
    assert.equal(st.loadTasks().find((t) => t.id === 'task-watch-e2e').watchTimeoutNotifiedAt, wt.watchTimeoutNotifiedAt, 'reminder not regenerated next round')
    assert.equal(st.loadEvents().length, 2)
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    fs.rmSync(root, { recursive: true, force: true })
  }
})

console.log(`\n${passed} alerts checks passed`)
