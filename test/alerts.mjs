// 巡检告警辅助回归：opencode 连续失败聚合、旧事件自动归档、关注查看任务超时未回写提醒。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createEngine } from '../lib/engine.js'
import {
  buildOpencodeFailureAlert, pruneDeliveredEvents, buildWatchTimeoutAlerts,
  OPENCODE_FAIL_WINDOW_MS, EVENT_AUTO_ARCHIVE_MS, WATCH_CHECK_TIMEOUT_MS,
} from '../lib/alerts.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok -', name) }
  catch (e) { console.error('FAIL -', name, '\n ', e?.stack || e); process.exitCode = 1 }
}
const NOW = new Date(2026, 11, 28, 21, 30, 0).getTime()
const MIN = 60000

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
    await en.tick()
    const evs = st.loadEvents().map((e) => e.id).sort()
    assert.deepEqual(evs, ['ev-new', 'ev-old-2'])
    const a = st.loadAudit(50).find((x) => x.type === 'events_auto_archived')
    assert.ok(a && a.count === 1 && a.ids.includes('ev-old-1'))
    assert.ok(st.loadState().archivedEventKeys && st.loadState().archivedEventKeys.k1, 'archived dedupeKey remembered so repeat scanners do not re-add it')
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

console.log(`\n${passed} alerts checks passed`)
