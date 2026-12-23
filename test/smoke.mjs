import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inQuietHours, sanitizeSettings, sanitizeTrigger, defaultSettings, defaultTriggers, localDateString } from '../lib/store.js'
import { parseFeed, hashId, scanSessions, buildInsightFindings, rangeToDays } from '../lib/sources.js'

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
  assert.equal(s.sources.mail.readMode, 'headers')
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
  const s = sanitizeSettings({ intervalMinutes: 1, dailyLimit: -5, quiet: { enabled: true, start: '25:00' }, interests: ['AI', 'AI', ' 游戏 '], levels: { L4: 'auto' }, sources: { rss: ['https://a.example/feed'] } })
  assert.equal(s.intervalMinutes, 5)
  assert.equal(s.dailyLimit, 0)
  assert.equal(s.quiet.enabled, true)
  assert.equal(s.quiet.start, '23:00')
  assert.deepEqual(s.interests, ['AI', '游戏'])
  assert.equal(s.levels.L4, 'auto')
  assert.equal(s.sources.rss.length, 1)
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

ok('rss + atom parse', () => {
  const rss = '<rss><channel><item><title><![CDATA[Hello &amp; 世界]]></title><link>https://a.example/1</link><pubDate>Mon, 21 Dec 2026 10:00:00 GMT</pubDate><description>第一段</description></item></channel></rss>'
  const a = parseFeed(rss)
  assert.equal(a.length, 1)
  assert.equal(a[0].title, 'Hello & 世界')
  assert.equal(a[0].link, 'https://a.example/1')
  assert.ok(a[0].date > 0)
  const atom = '<feed><entry><title>Atom 标题</title><link rel="alternate" href="https://b.example/x"/><updated>2026-12-21T10:00:00Z</updated><summary>摘要</summary></entry></feed>'
  const b = parseFeed(atom)
  assert.equal(b.length, 1)
  assert.equal(b[0].link, 'https://b.example/x')
})

ok('hashId deterministic', () => {
  assert.equal(hashId('x', 'abc'), hashId('x', 'abc'))
  assert.notEqual(hashId('x', 'abc'), hashId('x', 'abd'))
})

ok('rangeToDays', () => {
  assert.equal(rangeToDays('7d'), 7)
  assert.equal(rangeToDays('14d'), 14)
  assert.equal(rangeToDays('30d'), 30)
  assert.equal(rangeToDays('all'), 365)
})

ok('behaviour insight from synthetic sessions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-sessions-'))
  for (const [id, title, text] of [['session-a', '测试会话', '帮我看看这个插件的主动发现功能，插件怎么做'], ['session-b', '第二个会话', '插件主动发现的任务提醒要怎么做']]) {
    const ws = path.join(root, '--D-Demo--', id)
    fs.mkdirSync(ws, { recursive: true })
    const lines = [
      { type: 'session', id, cwd: 'D:\\Demo' },
      { type: 'session/title', data: { title } },
      { type: 'user/message', data: { content: [{ type: 'text', text }], source: { kind: 'user' } } },
    ]
    fs.writeFileSync(path.join(ws, 'session.v4.jsonl'), lines.map((x) => JSON.stringify(x)).join('\n'))
  }
  const ins = scanSessions({ days: 7, sessionsRoot: root })
  assert.equal(ins.recent, 2)
  assert.ok(ins.topKeywords.length >= 1)
  const findings = buildInsightFindings(ins)
  assert.ok(findings.length >= 1)
  assert.ok(findings[0].title.includes('2 个会话'))
  fs.rmSync(root, { recursive: true, force: true })
})

ok('localDateString format', () => {
  assert.match(localDateString(new Date(2026, 11, 22)), /^2026-12-22$/)
})

console.log(`\n${passed} checks passed`)
