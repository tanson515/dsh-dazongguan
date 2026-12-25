import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sanitizeSettings, sanitizeTrigger, defaultSettings, defaultTriggers, localDateString } from '../lib/store.js'
import { hashId } from '../lib/sources.js'
import { clientLedgerView } from '../index.js'
import { PLAIN_GUIDE, PLAIN_FIELD_GUIDE, PLAIN_ALL_GUIDE, dispatchBoardCopy, LEARNING_INTRO_TEXT, learningWaitReply, buildLearningReport } from '../lib/plain.js'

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
  assert.equal(s.onboardingStage, 'welcome')
  assert.equal(s.onboardingDone, false)
  assert.equal(s.backup.enabled, false)
  assert.equal(s.backup.dailyAt, '03:00')
  assert.ok(pathIsAbsolute(s.backup.dir))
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
  assert.equal(s.onboardingStage, 'welcome')
  assert.equal(sanitizeSettings({ onboardingDone: true }).onboardingStage, 'ready', 'old installs are treated as ready')
  assert.equal(sanitizeSettings({ onboardingDone: true, onboardingStage: 'learning' }).onboardingStage, 'learning')
  const bk = sanitizeSettings({ backup: { enabled: true, dir: 'relative-dir', dailyAt: '99:99' } }).backup
  assert.equal(bk.enabled, true)
  assert.equal(bk.dailyAt, '03:00')
  assert.ok(pathIsAbsolute(bk.dir))
})

function pathIsAbsolute(p) { return /^[A-Za-z]:[\\/]/.test(String(p || '')) || String(p || '').startsWith('/') }

ok('default triggers v3: E2 patrol, E5 insight, E6/E7/E9 task (E1 removed)', () => {
  const t = defaultTriggers()
  assert.equal(t.length, 5)
  assert.deepEqual(t.map((x) => x.id), ['E2', 'E5', 'E6', 'E7', 'E9'])
  assert.equal(t.find((x) => x.id === 'E1'), undefined)
  assert.equal(t.find((x) => x.id === 'E2').schedule.minutes, 60)
  assert.equal(t.find((x) => x.id === 'E2').params.patrol, true)
  assert.equal(t.find((x) => x.id === 'E5').schedule.minutes, 360)
  assert.equal(t.find((x) => x.id === 'E5').name, '了解你')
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

ok('N10 plain-language guide: conclusion/impact/action, examples, self-check, field rules', () => {
  for (const k of ['先说结论', '对老板有什么影响', '要不要老板', '固定表格版式', 'Markdown 表格', '表头和单元格也都要说人话', '术语', '日志原文', '技术细节', '不要编', '表格版式与白话不冲突', '正例', '反例', '发送前自检']) assert.ok(PLAIN_GUIDE.includes(k), 'guide missing: ' + k)
  for (const k of ['写进界面的字也必须遵守', '任务标题', '下一步', '备注', '档案', '术语', '技术细节', '正例', '反例', '自检', '不编']) assert.ok(PLAIN_FIELD_GUIDE.includes(k), 'field guide missing: ' + k)
  assert.ok(PLAIN_ALL_GUIDE.includes(PLAIN_GUIDE) && PLAIN_ALL_GUIDE.includes(PLAIN_FIELD_GUIDE), 'combined guide includes both')
  const idxSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(idxSrc.includes('title/nextStep/notes 会直接显示给老板，必须说人话'), 'task tool description requires plain fields')
  assert.ok(idxSrc.includes('四节必须说人话'), 'dossier tool description requires plain fields')
  assert.ok(idxSrc.includes('topic/sources/condition/summary 会直接显示在老板的关注页'), 'watch tool description requires plain fields')
  assert.ok(idxSrc.includes('必须带 taskTitle') && idxSrc.includes('taskSummary'), 'dispatch tool asks for plain board title/summary')
  const fallback = dispatchBoardCopy({ agent: 'dsh', message: '继续《AI 硬件项目接手与文档审核》的收尾，仍只改文档，不改代码、配置、凭据（task-insight-f0d22a1fdf）。\n\n先看 D:\\hardware project\\_review\\G-文档改动总账.md' })
  assert.equal(fallback.title, '交给 dsh 的任务', 'raw long technical instruction is not copied into board title')
  assert.ok(!fallback.notes.includes('task-insight') && !fallback.notes.includes('hardware project'), 'raw instruction is not copied into notes')
  assert.equal(fallback.nextStep, '已交给 dsh 开始处理')
  const given = dispatchBoardCopy({ agent: 'dsh', message: 'raw technical task instruction', taskTitle: ' AI 硬件项目文档收尾 ', taskSummary: '已把文档收尾交给原 DSH 会话，结果还没回来。' })
  assert.equal(given.title, 'AI 硬件项目文档收尾'); assert.equal(given.notes, '已把文档收尾交给原 DSH 会话，结果还没回来。')
  assert.equal(dispatchBoardCopy({ agent: 'opencode', message: '帮我修复报价机器人报错' }).title, '帮我修复报价机器人报错')
})

ok('N11 learning intro, wait reply and report are plain and contain progress/table/facts', () => {
  assert.ok(LEARNING_INTRO_TEXT.includes('请稍等，我正在了解你') && LEARNING_INTRO_TEXT.includes('了解报告') && LEARNING_INTRO_TEXT.includes('再让我们一起工作'))
  const wait = learningWaitReply({ job: { status: 'running', phase: 'summarize', done: 3, total: 10 } })
  assert.ok(wait.includes('请稍等，我还在了解你') && wait.includes('30%') && wait.includes('已看 3/10 个会话') && wait.includes('了解报告'))
  assert.ok(learningWaitReply({ job: { status: 'error', done: 64, total: 229 } }).includes('正在重试'))
  const report = buildLearningReport({
    ledger: { sessionCount: 12, days: 7, items: [{ title: '报价机器人排查', summary: '已查清原因', status: 'continue', nextSteps: ['继续观察'], recentAt: 2 }], roster: { agents: [{ id: 'dsh', label: 'DSH', usedFor: '查资料与维护插件' }] } },
    habits: { habits: [{ statement: '汇报先说结论', status: 'active' }, { statement: '旧习惯', status: 'retired' }] },
    days: 7,
  })
  assert.ok(report.includes('我已经完成「了解你」') && report.includes('| 事项 | 现在到哪一步 | 接下来我会做 |') && report.includes('报价机器人排查') && report.includes('汇报先说结论') && report.includes('DSH') && !report.includes('旧习惯'))
  assert.ok(!report.includes('undefined'))
})

console.log(`\n${passed} checks passed`)
