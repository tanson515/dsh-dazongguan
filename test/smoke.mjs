import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sanitizeSettings, sanitizeTrigger, defaultSettings, defaultTriggers, localDateString } from '../lib/store.js'
import { hashId } from '../lib/sources.js'
import { clientLedgerView } from '../index.js'

let passed = 0
function ok(name, fn) {
  try { fn(); passed += 1; console.log('ok -', name) } catch (e) { console.error('FAIL -', name, '\n ', e.message); process.exitCode = 1 }
}

ok('defaults match PRD (Q9/Q30)', () => {
  const s = defaultSettings()
  assert.equal(s.intervalMinutes, undefined)
  assert.equal(s.dailyLimit, undefined)
  assert.equal(s.quiet, undefined)
  assert.equal(s.interests, undefined)
  assert.equal(s.defaultAction, undefined)
  assert.equal(s.llm.dailyBudget, 0)
  assert.equal(s.levels.L3, 'confirm')
  assert.equal(s.levels.L4, 'deny')
  assert.equal(s.sources.session, true)
  assert.equal(s.channels.sessionId, '')
  assert.equal(s.channels.inbox, undefined)
  assert.equal(s.tasks.stallDays, 3)
})

ok('settings sanitize + defaults (legacy keys dropped)', () => {
  const s = sanitizeSettings({ intervalMinutes: 1, dailyLimit: -5, quiet: { enabled: true, start: '25:00' }, interests: ['AI', 'AI', ' 游戏 '], defaultAction: 'A4', levels: { L4: 'auto' }, tasks: { stallDays: 99 }, channels: { inbox: false }, sources: { session: false, rss: ['https://a.example/feed'] } })
  assert.equal(s.intervalMinutes, undefined)
  assert.equal(s.dailyLimit, undefined)
  assert.equal(s.quiet, undefined)
  assert.equal(s.interests, undefined)
  assert.equal(s.defaultAction, undefined)
  assert.equal(s.channels.inbox, undefined)
  assert.equal(s.tasks.stallDays, 30)
  assert.equal(s.levels.L4, 'auto')
  assert.equal(s.sources.session, false)
  assert.equal(s.sources.rss, undefined) // 外部抓取来源已下线，旧字段忽略
})

ok('default triggers v3: E2 patrol, E5 insight, E6/E7/E9 task (E1 removed)', () => {
  const t = defaultTriggers()
  assert.equal(t.length, 5)
  assert.deepEqual(t.map((x) => x.id), ['E2', 'E5', 'E6', 'E7', 'E9'])
  assert.equal(t.find((x) => x.id === 'E1'), undefined)
  assert.equal(t.find((x) => x.id === 'E2').schedule.minutes, 60)
  assert.equal(t.find((x) => x.id === 'E2').params.patrol, true)
  assert.equal(t.find((x) => x.id === 'E5').schedule.minutes, 360)
  assert.equal(t.find((x) => x.id === 'E9').params.watch, 'board')
})

ok('trigger sanitize', () => {
  const t = sanitizeTrigger({ name: '盯着 AI', kind: 'watch', params: { keywords: ['AI'] }, action: 'A1', level: 'L1' })
  assert.equal(t.kind, 'watch')
  assert.equal(t.action, 'A1')
  assert.equal(t.enabled, true)
  assert.ok(t.id)
})

ok('hashId deterministic', () => {
  assert.equal(hashId('x', 'abc'), hashId('x', 'abc'))
  assert.notEqual(hashId('x', 'abc'), hashId('x', 'abd'))
})

ok('localDateString format', () => {
  assert.match(localDateString(new Date(2026, 11, 22)), /^2026-12-22$/)
})

ok('overview ledger view keeps roster so Agent 一览 renders with real RPC shape', () => {
  const v = clientLedgerView({ generatedAt: 11, days: 14, items: [{ id: 'wi:1' }], sessionCount: 2, agents: { dsh: 1 }, roster: { generatedAt: 10, agents: [{ id: 'dsh', label: 'DSH' }] }, errors: {}, job: null })
  assert.deepEqual(v.roster.agents.map((a) => a.id), ['dsh'])
  assert.equal(v.days, 14)
  assert.equal(v.job, null)
})

console.log(`\n${passed} checks passed`)
