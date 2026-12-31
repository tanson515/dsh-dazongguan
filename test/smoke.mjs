import './isolate-env.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore, sanitizeSettings, sanitizeTrigger, defaultSettings, defaultTriggers, localDateString } from '../lib/store.js'
import { hashId } from '../lib/sources.js'
import { clientLedgerView, applyTaskPolicy, manualTaskEditConsumesPending, persistTaskUpdate } from '../index.js'
import { consumePendingOwner, applyLiveEvidenceToTasks } from '../lib/progress.js'
import { PLAIN_GUIDE, PLAIN_FIELD_GUIDE, PLAIN_ALL_GUIDE, dispatchBoardCopy, LEARNING_INTRO_TEXT, learningWaitReply, buildLearningReport } from '../lib/plain.js'
import { buildResumeReviewBlock, buildTaskUpdate, buildDispatchLink } from '../lib/resume.js'
import { TOOL_HELP, TOOL_HELP_NAMES, resolveToolHelpTopic, toolHelpTopicNames } from '../lib/tool-help.js'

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
  assert.equal(s.tasks.defaultAdvancePolicy, 'manual', 'default: wait for the user instead of auto-advancing')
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
  assert.equal(s.tasks.defaultAdvancePolicy, 'manual', 'invalid/missing default policy falls back to manual')
  assert.equal(sanitizeSettings({ tasks: { defaultAdvancePolicy: 'auto' } }).tasks.defaultAdvancePolicy, 'auto')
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

ok('default triggers merged (2026-12-27): E2 heartbeat + E6 task/session patrol (old E5/E7/E9 folded)', () => {
  const t = defaultTriggers()
  assert.equal(t.length, 2)
  assert.deepEqual(t.map((x) => x.id), ['E2', 'E6'])
  assert.equal(t.find((x) => x.id === 'E2').schedule.minutes, 60)
  assert.equal(t.find((x) => x.id === 'E2').params.patrol, true)
  assert.equal(t.find((x) => x.id === 'E6').schedule.minutes, 5)
  assert.equal(t.find((x) => x.id === 'E6').params.watch, 'all')
  assert.deepEqual(t.find((x) => x.id === 'E6').params.checks, { discovery: true, pending: true, jobs: true, board: true, progress: true })
})

ok('trigger sanitize', () => {
  const t = sanitizeTrigger({ name: '盯着 AI', kind: 'watch', params: { keywords: ['AI'] }, action: 'A1', level: 'L1' })
  assert.equal(t.kind, 'watch')
  assert.equal(t.action, 'A1')
  assert.equal(t.enabled, true)
  assert.ok(t.id)
})

ok('opencode review regression: tasks.policy helper updates only policy without touching updatedAt; prefs help mentions defaultAdvancePolicy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-smoke-policy-'))
  try {
    const store = createStore(dir)
    store.upsertTask({ id: 'task-policy-t', title: '策略修改不改时间', status: 'review', updatedAt: 12345, pendingOwnerSig: 'pending-sig', pendingOwnerSessionKey: 'dsh:s-policy', pendingOwnerAt: 12346, liveUserSigs: { 'dsh:s-policy': 'old' } })
    store.saveSettings({ tasks: { defaultAdvancePolicy: 'manual' } })
    const r = applyTaskPolicy(store, 'task-policy-t', 'auto')
    assert.equal(r.ok, true); assert.equal(r.effective, 'auto')
    let t = store.loadTasks().find((x) => x.id === 'task-policy-t')
    assert.equal(t.advancePolicy, 'auto'); assert.equal(t.updatedAt, 12345, 'policy change must not refresh updatedAt')
    assert.equal(t.pendingOwnerSig, undefined, 'policy change consumes pending owner message')
    assert.equal(t.liveUserSigs['dsh:s-policy'], 'pending-sig', 'consumed pending fingerprint is remembered in map')
    assert.equal(t.liveUserSig, 'pending-sig')
    const r2 = applyTaskPolicy(store, 'task-policy-t', '')
    t = store.loadTasks().find((x) => x.id === 'task-policy-t')
    assert.equal(r2.effective, 'manual'); assert.equal(t.updatedAt, 12345)
    assert.ok(store.loadAudit(20).filter((a) => a.type === 'task_policy_changed' && a.taskId === 'task-policy-t').length >= 2)
    assert.ok(TOOL_HELP.dazongguan_prefs.includes('defaultAdvancePolicy') && TOOL_HELP.dazongguan_prefs.includes('manual'), 'full prefs help documents defaultAdvancePolicy')
    const idxSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    assert.ok(idxSrc.includes('defaultAdvancePolicy 设置新任务默认推进策略'), 'prefs tool description documents defaultAdvancePolicy')
    assert.ok(idxSrc.includes('consumePendingOwner(tk)'), 'insight setStatus consumes pending owner message')
    assert.equal(manualTaskEditConsumesPending({ pinnedFields: [] }), false, 'pinnedFields unlock preserves pending for replay')
    assert.equal(manualTaskEditConsumesPending({ pinnedFields: ['status'] }), false)
    assert.equal(manualTaskEditConsumesPending({ status: 'paused' }), true)
    assert.equal(manualTaskEditConsumesPending({ nextStep: 'manual' }), true)
    assert.equal(manualTaskEditConsumesPending({ advancePolicy: 'manual' }), true)
    // 真实 createStore：显式改状态消费 pending 后，存储层必须真正删除 pending 字段（upsertTask 合并不了删除键）。
    store.upsertTask({ id: 'task-update-t', title: '人工暂停持久化', status: 'review', advancePolicy: 'auto', pinnedFields: ['status'], nextStep: '等验收', pendingOwnerSig: 'pnew', pendingOwnerAt: 888, pendingOwnerSessionKey: 'dsh:s-up', pendingOwnerNextStep: 'pnext', liveUserSigs: { 'dsh:s-up': 'old' }, updatedAt: 777, statusChangedAt: 777 })
    let cur = store.loadTasks().find((x) => x.id === 'task-update-t')
    consumePendingOwner(cur)
    persistTaskUpdate(store, cur, { status: 'paused', pinnedFields: [] }, { clearPending: true })
    let saved = store.loadTasks().find((x) => x.id === 'task-update-t')
    assert.equal(saved.status, 'paused')
    assert.equal(saved.pendingOwnerSig, undefined, 'store reload must not retain deleted pendingOwnerSig')
    assert.equal(saved.pendingOwnerAt, undefined, 'store reload must not retain pendingOwnerAt')
    assert.equal(saved.pendingOwnerNextStep, undefined)
    assert.equal(saved.liveUserSigs['dsh:s-up'], 'pnew')
    const liveAfterPause = applyLiveEvidenceToTasks([saved], [], Date.now() + 60000, { tasks: { defaultAdvancePolicy: 'auto' } }).tasks[0]
    assert.equal(liveAfterPause.status, 'paused', 'same-ms/clock-rollback stale guard cannot replay deleted pending after explicit status edit')
    // 仅解锁 pinnedFields：保留 pending 并刷新 pendingOwnerAt=updatedAt，下一 tick 无会话仍能重放。
    store.upsertTask({ id: 'task-unlock-t', title: '解锁保留pending', status: 'review', advancePolicy: 'auto', pinnedFields: ['status'], nextStep: '等验收', pendingOwnerSig: 'unlock-sig', pendingOwnerAt: 100, pendingOwnerSessionKey: 'dsh:s-unlock', pendingOwnerNextStep: '解锁后下一步', updatedAt: 100, statusChangedAt: 100 })
    cur = store.loadTasks().find((x) => x.id === 'task-unlock-t')
    persistTaskUpdate(store, cur, { pinnedFields: [] }, { clearPending: false })
    saved = store.loadTasks().find((x) => x.id === 'task-unlock-t')
    assert.equal(saved.pendingOwnerSig, 'unlock-sig')
    assert.equal(saved.pendingOwnerAt, saved.updatedAt, 'pending capture time refreshed to upsert updatedAt')
    const liveUnlock = applyLiveEvidenceToTasks([saved], [], Date.now() + 60000, { tasks: { defaultAdvancePolicy: 'auto' } }).tasks[0]
    assert.equal(liveUnlock.status, 'doing'); assert.equal(liveUnlock.nextStep, '解锁后下一步')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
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
  for (const k of ['先说结论', '对老板有什么影响', '要不要老板', '重点卡片 + 简短清单', '引用块', 'dzg-card', '不再默认输出大段 Markdown 表格', '术语', '日志原文', '技术细节', '不要编', '卡片/清单版式与白话不冲突', '正例', '反例', '发送前自检']) assert.ok(PLAIN_GUIDE.includes(k), 'guide missing: ' + k)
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

ok('lossless token tool help: full original usage stays available on demand; schema keeps only short descriptions', () => {
  assert.equal(TOOL_HELP_NAMES.length, 17, 'all original tools retain a help entry')
  assert.equal(resolveToolHelpTopic('dispatch'), TOOL_HELP.dazongguan_dispatch)
  assert.equal(resolveToolHelpTopic('dazongguan_task'), TOOL_HELP.dazongguan_task)
  assert.equal(resolveToolHelpTopic('no-such-tool'), '')
  assert.ok(toolHelpTopicNames().includes('dispatch') && toolHelpTopicNames().includes('reconcile'))
  assert.ok(TOOL_HELP.dazongguan_dispatch.includes('taskTitle') && TOOL_HELP.dazongguan_dispatch.includes('原负责 agent 的原会话'), 'full dispatch rules remain available via help')
  assert.ok(TOOL_HELP.dazongguan_task.includes('resumeProbe') && TOOL_HELP.dazongguan_reconcile.includes('finish'), 'probe/reconcile details remain available via help')
  assert.ok(TOOL_HELP.dazongguan_task.includes('仅有效 auto 任务') && TOOL_HELP.dazongguan_task.includes('manual/observe 不会'), 'task help limits auto resume to effective-auto tasks')
  const idxSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(idxSrc.includes("name: 'dazongguan_help'"), 'on-demand help tool is registered')
  assert.ok(!idxSrc.includes('把任务派给其他 agent（agent-mesh 任务总线），或让它继续之前的对话'), 'old verbose dispatch description no longer bloats every-step schema')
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
  assert.ok(report.includes('我已经完成「了解你」') && report.includes('```dzg-card') && report.includes('"title":"报价机器人排查"') && report.includes('报价机器人排查') && report.includes('汇报先说结论') && report.includes('DSH') && !report.includes('旧习惯') && !report.includes('| 事项 |'))
  assert.ok(!report.includes('undefined'))
})

ok('N14 heartbeat resume review: enumerates paused under exact ids, forbids skipping, keeps waiting/todo out of auto decisions', () => {
  const now = 1798186200000
  const tasks = [
    { id: 'p1', title: '交易机器人', status: 'paused', agent: 'opencode', resumeWhen: '等共用 Python 组件的 requests、pip 恢复后再测重启', updatedAt: now },
    { id: 'p2', title: '小说改真人剧集', status: 'paused', agent: 'hermes · default', resumeWhen: 'Hermes 环境恢复后从 5/43 续跑', resumeCheckedAt: now - 3600000, resumeCheckNote: '上次还没恢复' },
    { id: 'p-arch', title: '已归档暂停', status: 'paused', archived: true, resumeWhen: '不应列' },
    { id: 'w1', title: '摄像头项目', status: 'waiting', nextStep: '等老板拍板三件事' },
    { id: 'r1', title: '待老板验收', status: 'review' },
    { id: 't1', title: '三项自检', status: 'todo', nextStep: '等排期' },
    { id: 'd1', title: '在跑工作', status: 'doing' },
  ]
  const b = buildResumeReviewBlock(tasks, now)
  assert.equal(b.paused, 2); assert.equal(b.waiting, 2); assert.equal(b.todo, 1); assert.ok(b.hasWork)
  assert.deepEqual(b.pausedIds, ['p1', 'p2'])
  assert.ok(b.text.includes('【暂停任务复查 · 本轮必须执行，不是可选】'))
  assert.ok(b.text.includes('不要照抄旧备注') && b.text.includes('不得跳过'), 'forces real verification before replying')
  assert.ok(b.text.includes('必须加 resumeCheckNote') && b.text.includes('status 改 doing') && b.text.includes('existingTaskId=<本任务id>'), 'instructs resume + link dispatch to original task')
  assert.ok(b.text.includes('id=p1') && b.text.includes('requests、pip 恢复后再测重启'))
  assert.ok(b.text.includes('id=p2') && b.text.includes('上次复查 ') && b.text.includes('上次还没恢复'), 'shows prior check for reference')
  assert.ok(!b.text.includes('p-arch'), 'archived paused tasks excluded')
  assert.ok(b.text.includes('【只汇总、不要代选') && b.text.includes('id=w1') && b.text.includes('id=r1') && b.text.includes('id=t1'))
  assert.ok(b.text.includes('不要替老板选方案') && b.text.includes('不要擅自排期'))
  assert.ok(b.text.includes('最终回复不能只写「本轮无事」'))
  const empty = buildResumeReviewBlock([{ id: 'done', status: 'done' }], now)
  assert.equal(empty.paused, 0); assert.equal(empty.hasWork, false)
  assert.ok(empty.text.includes('当前没有 paused') && empty.text.includes('才可简短回「本轮无事」'))
  const waitOnly = buildResumeReviewBlock([{ id: 'w1', title: '等拍板', status: 'waiting', nextStep: '等老板' }], now)
  assert.ok(waitOnly.text.includes('【只汇总、不要代选') && waitOnly.text.includes('最终回复不能只写「本轮无事」'))
  assert.equal(buildResumeReviewBlock(tasks, now).text.includes('p-arch'), false, 'pure function does not mutate/read archived')
})

ok('N14 task update metadata & dispatch link pure helpers record resume check/audit and attach back to existing task', () => {
  const now = 1798186200000
  const paused = { id: 'tk1', title: '交易机器人', status: 'paused', agent: 'opencode', resumeWhen: '组件恢复' }
  const ok = buildTaskUpdate(paused, { status: 'doing', resumeCheckNote: '实测 requests/binance 等都可导入' }, now)
  assert.equal(ok.audit.type, 'task_resumed')
  assert.equal(ok.patch.resumeCheckNote, '实测 requests/binance 等都可导入')
  assert.equal(ok.patch.resumeCheckedAt, now); assert.equal(ok.patch.resumedAt, now)
  const no = buildTaskUpdate(paused, { resumeCheckNote: '还缺 Hermes 网关' }, now)
  assert.equal(no.audit.type, 'task_resume_checked')
  assert.equal(no.patch.status, undefined, 'not-met check does not resume')
  assert.equal(no.patch.resumedAt, undefined); assert.equal(no.patch.resumeCheckedAt, now)
  assert.equal(buildTaskUpdate({ id: 'x', status: 'doing' }, { status: 'doing' }, now).audit, null, 'unrelated update has no resume audit')
  const link = buildDispatchLink(paused, { agent: 'opencode', meshTaskId: 'mesh-9', session: 'ses_orig', nextStep: '先验一次机器人重启', now })
  assert.equal(link.meshTaskId, 'mesh-9'); assert.equal(link.dispatchResumed, true); assert.equal(link.continued, true)
  assert.equal(link.status, undefined, 'dispatch link never changes paused by itself; the update tool resumes')
  const link2 = buildDispatchLink({ ...paused }, { agent: 'opencode', meshTaskId: 'mesh-10', session: 'ses_orig', now })
  assert.equal(link2.status, undefined, 'paused task must be recorded as checked/doing through update before linking dispatch')
  assert.equal(link2.meshStatus, 'queued')
})

ok('owner guidance carries shared-memory privacy/write boundary', () => {
  const src = fs.readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8')
  assert.ok(src.includes('SHARED_MEMORY_WRITE_BOUNDARY') && src.includes('shared-memory 写入边界'))
  assert.ok(src.includes('绝不把用户习惯/个人画像') && src.includes('用户习惯只留在大总管内部 habits.json'))
})

console.log(`\n${passed} checks passed`)
