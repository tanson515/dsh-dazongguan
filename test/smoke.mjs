import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inQuietHours, sanitizeSettings, sanitizeTrigger, defaultSettings, defaultTriggers, localDateString } from '../lib/store.js'
import { hashId } from '../lib/sources.js'

let passed = 0
function ok(name, fn) {
  try { fn(); passed += 1; console.log('ok -', name) } catch (e) { console.error('FAIL -', name, '\n ', e.message); process.exitCode = 1 }
}

ok('defaults match PRD (Q9/Q30)', () => {
  const s = defaultSettings()
  assert.equal(s.intervalMinutes, 60)
  assert.equal(s.dailyLimit, 0)
  assert.equal(s.quiet.enabled, false)
  assert.equal(s.llm.dailyBudget, 0)
  assert.equal(s.levels.L3, 'confirm')
  assert.equal(s.levels.L4, 'deny')
  assert.equal(s.sources.session, true)
  assert.equal(s.channels.sessionId, '')
})

ok('quiet hours object semantics', () => {
  const d = (h, m) => new Date(2026, 11, 22, h, m)
  assert.equal(inQuietHours(d(23, 30), { enabled: false, start: '23:00', end: '08:00' }), false)
  assert.equal(inQuietHours(d(23, 30), { enabled: true, start: '23:00', end: '08:00' }), true)
  assert.equal(inQuietHours(d(3, 0), { enabled: true, start: '23:00', end: '08:00' }), true)
  assert.equal(inQuietHours(d(12, 0), { enabled: true, start: '23:00', end: '08:00' }), false)
  assert.equal(inQuietHours(d(12, 0), { enabled: true, start: '10:00', end: '10:00' }), false)
})

ok('settings sanitize + defaults', () => {
  const s = sanitizeSettings({ intervalMinutes: 1, dailyLimit: -5, quiet: { enabled: true, start: '25:00' }, interests: ['AI', 'AI', ' 游戏 '], levels: { L4: 'auto' }, sources: { session: false, rss: ['https://a.example/feed'] } })
  assert.equal(s.intervalMinutes, 5)
  assert.equal(s.dailyLimit, 0)
  assert.equal(s.quiet.enabled, true)
  assert.equal(s.quiet.start, '23:00')
  assert.deepEqual(s.interests, ['AI', '游戏'])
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

console.log(`\n${passed} checks passed`)
