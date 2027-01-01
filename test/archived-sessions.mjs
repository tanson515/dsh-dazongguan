import './isolate-env.mjs'
// 2027-01-01 归档会话收尾 + 「值得做」推理预算/重试回归（隔离 store + fake LLM，不碰真实用户数据）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import {
  linkedSessionKeys, allLinkedSessionsArchived, isTaskClosedByArchivedSession, reconcileArchivedSessionTasks,
  ARCHIVED_CLOSED_SUMMARY, ARCHIVED_CLOSED_PENDING_NOTICE,
} from '../lib/archived-sessions.js'
import { readArchivedSessionKeys, insightSummaryLists } from '../lib/insight.js'
import { createProactive, DISCOVERY_VERSION } from '../lib/proactive.js'
import { buildPatrolBrief, classifyTaskAdvance } from '../lib/heartbeat.js'
import { buildResumeReviewBlock } from '../lib/resume.js'
import { sweepTaskRuntime } from '../lib/task-runtime.js'
import { runLiveEvidenceSync } from '../lib/progress.js'
import { buildNightlyReconcilePrompt } from '../lib/nightly-reconcile.js'
import { linkedTaskForSession } from '../lib/session-discovery.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-archived-'))
let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok -', name) }
  catch (e) { console.error('FAIL -', name, '\n ', e?.stack || e); process.exitCode = 1 }
}
function mkStore(name) {
  const s = createStore(path.join(ROOT, name))
  const cfg = s.loadSettings()
  cfg.enabled = true; cfg.onboardingDone = true; cfg.onboardingStage = 'ready'
  cfg.channels = { ...cfg.channels, sessionId: 'owner-test', windowsToast: false }
  cfg.llm = { ...cfg.llm, enabled: false }
  s.saveSettings(cfg); s.saveTriggers([]); s.saveTasks([]); s.saveState({}); s.saveRuntime({ version: 1, updatedAt: 0, items: [] })
  s.saveWatches({ version: 1, seeded: false, items: [], updatedAt: 0 })
  s.saveLedger({ generatedAt: 0, days: 7, lastScanAt: 0, items: [], sessionMeta: {}, sessions: {}, habits: {}, roster: {} })
  return s
}
function setArchivedDsh(ids) {
  const dir = path.join(process.env.DSH_HOME, 'storages')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify({ global: { archivedSessionIds: ids } }), 'utf8')
}
const T = new Date(2027, 0, 1, 16, 0, 0).getTime()
const sessionKeys = (t) => ({ ...t })

await ok('归档 key 归一：合并显式字段、裸 id 后缀匹配、同一 id 去重、部分/无关联不误判', () => {
  assert.deepEqual(linkedSessionKeys({ sessionKeys: ['dsh:session-x'], sessionId: 'session-x', sessionIds: ['session-x', 'session-y'], dispatchSession: 'ses_a', previousDispatchSession: 'old' }), ['dsh:session-x', 'session-y', 'ses_a', 'old'])
  assert.equal(allLinkedSessionsArchived({ sessionKeys: ['dsh:session-x'], sessionId: 'session-x', dispatchSession: 'session-x' }, new Set(['dsh:session-x'])), true)
  assert.equal(allLinkedSessionsArchived({ sessionId: 'ses_abc' }, new Set(['opencode:ses_abc'])), true)
  assert.equal(allLinkedSessionsArchived({ sessionKeys: ['hermes:h1'] }, new Set(['hermes:h1'])), true)
  assert.equal(allLinkedSessionsArchived({ sessionKeys: ['dsh:a', 'opencode:b'] }, new Set(['dsh:a'])), false, 'partial archive must not close')
  assert.equal(allLinkedSessionsArchived({ status: 'doing', title: '无关联' }, new Set(['dsh:a'])), false, 'no linked session must not close')
  assert.equal(allLinkedSessionsArchived({ sessionKeys: ['dsh:a'] }, new Set()), false)
  assert.equal(allLinkedSessionsArchived({ sessionKeys: ['dsh:a'] }, new Set(['opencode:a'])), false, 'explicit wrong agent prefix must not match by suffix')
})

await ok('全部关联会话归档：waiting 任务自动 done、清待重放/冲突/探针、取消工作单、写审计且幂等', async () => {
  const s = mkStore('reconcile-basic')
  s.saveTasks([sessionKeys({
    id: 'task-x', title: '等老板验收的归档任务', status: 'waiting', updatedAt: T - 1000, createdBy: 'test',
    sessionKeys: ['dsh:session-x'], sessionId: 'session-x', dispatchSession: 'session-x',
    pendingOwnerSig: 'sig-x', pendingOwnerAt: T - 500, pendingOwnerSessionKey: 'dsh:session-x', pendingOwnerText: '旧消息', pendingOwnerNextStep: '旧下一步',
    syncConflict: { ambiguous: true, sessionKey: 'dsh:session-x', fields: ['status'], observedNextStep: '旧' },
    reviewNeeded: true, reviewNote: '待核对', resumeProbe: { kind: 'file', path: 'D:/x' }, doneProbe: { kind: 'file', path: 'D:/x' },
    resumeNextCheckAt: T - 10, resumeCheckState: 'not_met', activeWorkId: 'wk-q1',
  })])
  s.saveRuntime({ version: 1, updatedAt: T - 100, items: [
    { id: 'wk-q1', taskId: 'task-x', kind: 'resume', status: 'queued', title: '旧工单' },
    { id: 'wk-other', taskId: 'task-other', kind: 'resume', status: 'queued', title: '别的工单' },
  ] })
  const keys = new Set(['dsh:session-x'])
  const r = reconcileArchivedSessionTasks(s, keys, T)
  assert.equal(r.closed, 1); assert.equal(r.changed, 1); assert.equal(r.cancelledWork, 1)
  const t = s.loadTasks().find((x) => x.id === 'task-x')
  assert.equal(t.status, 'done'); assert.equal(t.statusChangedAt, T); assert.equal(t.updatedAt, T)
  assert.equal(t.nextStep, ''); assert.equal(t.resultSummary, ARCHIVED_CLOSED_SUMMARY)
  assert.equal(t.archivedSessionClosedAt, T); assert.equal(t.archivedSessionClosedReason, 'linked_sessions_archived'); assert.equal(t.archivedSessionClosedFromStatus, 'waiting')
  assert.ok(isTaskClosedByArchivedSession(t))
  for (const k of ['pendingOwnerSig', 'pendingOwnerText', 'pendingOwnerAt', 'pendingOwnerSessionKey', 'pendingOwnerNextStep', 'resumeProbe', 'doneProbe', 'resumeNextCheckAt', 'resumeCheckState']) assert.ok(!(k in t), k + ' should be cleared')
  assert.equal(t.syncConflict, ''); assert.equal(t.reviewNeeded, false); assert.equal(t.activeWorkId, '')
  const rt = s.loadRuntime().items
  assert.equal(rt.find((x) => x.id === 'wk-q1').status, 'cancelled'); assert.equal(rt.find((x) => x.id === 'wk-q1').completedAt, T)
  assert.equal(rt.find((x) => x.id === 'wk-other').status, 'queued', 'other task work unaffected')
  const audits = s.loadAudit(50)
  const closed = audits.find((a) => a.type === 'task_closed_by_archived_sessions')
  assert.ok(closed); assert.equal(closed.taskId, 'task-x'); assert.equal(closed.fromStatus, 'waiting'); assert.equal(closed.toStatus, 'done'); assert.equal(closed.pinnedStatus, false); assert.equal(closed.sessionKeyCount, 1)
  assert.ok(audits.some((a) => a.type === 'runtime_work_cancelled' && a.taskId === 'task-x'))
  const auditCount = audits.length
  const r2 = reconcileArchivedSessionTasks(s, keys, T + 5000)
  assert.equal(r2.changed, 0); assert.equal(r2.closed, 0); assert.equal(r2.cancelledWork, 0)
  assert.equal(s.loadTasks().find((x) => x.id === 'task-x').updatedAt, T, 'idempotent reconcile must not touch updatedAt')
  assert.equal(s.loadAudit(50).length, auditCount, 'idempotent reconcile must not append audit')
})

await ok('pinnedFields.status：不覆盖锁定状态/下一步，但清除跟进信息并标记待确认；解锁后自动结案', () => {
  const s = mkStore('reconcile-pinned')
  s.saveTasks([{
    id: 'task-pinned', title: '锁定状态的归档任务', status: 'waiting', updatedAt: T - 1000,
    pinnedFields: ['status', 'nextStep'], nextStep: '人工锁定的下一步', sessionKeys: ['dsh:session-p'], activeWorkId: 'wk-p',
    pendingOwnerSig: 'sig-p', pendingOwnerText: '待重放', pendingOwnerAt: T - 10,
    syncConflict: { fields: ['status'], observedNextStep: '建议' }, reviewNeeded: true, resumeProbe: { kind: 'file', path: 'D:/x' },
  }])
  s.saveRuntime({ version: 1, updatedAt: 0, items: [{ id: 'wk-p', taskId: 'task-pinned', kind: 'resume', status: 'queued' }] })
  const keys = new Set(['dsh:session-p'])
  const r = reconcileArchivedSessionTasks(s, keys, T)
  assert.equal(r.pinnedPending, 1); assert.equal(r.closed, 0); assert.equal(r.cancelledWork, 1)
  let t = s.loadTasks().find((x) => x.id === 'task-pinned')
  assert.equal(t.status, 'waiting', 'pinned status must not be auto-changed'); assert.equal(t.nextStep, '人工锁定的下一步', 'pinned nextStep kept')
  assert.equal(t.archivedSessionClosedAt, T); assert.equal(t.archivedSessionPendingConfirm, true); assert.ok(isTaskClosedByArchivedSession(t))
  assert.ok(!('pendingOwnerSig' in t) && !('resumeProbe' in t)); assert.equal(t.syncConflict, ''); assert.equal(t.reviewNeeded, false)
  assert.equal(t.activeWorkId, ''); assert.equal(s.loadRuntime().items[0].status, 'cancelled')
  const a = s.loadAudit(20).find((x) => x.type === 'task_closed_by_archived_sessions')
  assert.ok(a && a.pinnedStatus === true && a.pendingConfirmation === true && a.toStatus === 'waiting')
  assert.equal(reconcileArchivedSessionTasks(s, keys, T + 1000).changed, 0, 'already marked pinned task is idempotent')
  // 老板解锁 status 后下一轮按归档证据自动结案，nextStep 仍被锁定保留
  const list = s.loadTasks(); list[0].pinnedFields = ['nextStep']; s.saveTasks(list)
  const r2 = reconcileArchivedSessionTasks(s, keys, T + 2000)
  assert.equal(r2.closed, 1)
  t = s.loadTasks().find((x) => x.id === 'task-pinned')
  assert.equal(t.status, 'done'); assert.equal(t.nextStep, '人工锁定的下一步'); assert.equal(t.archivedSessionClosedAt, T)
  assert.ok(!('archivedSessionPendingConfirm' in t))
})

await ok('pinned 非 status 字段与新标记：未锁 status 时仍自动 done，但保留锁定的 nextStep 并写待确认提示', () => {
  const s = mkStore('reconcile-pinned-next')
  s.saveTasks([
    { id: 't-a', title: '锁 nextStep', status: 'paused', pinnedFields: ['nextStep'], nextStep: '锁定下一步', resultSummary: '', sessionKeys: ['dsh:a'] },
    { id: 't-b', title: '未锁 nextStep', status: 'paused', sessionKeys: ['dsh:b'] },
  ])
  const r = reconcileArchivedSessionTasks(s, new Set(['dsh:a', 'dsh:b']), T)
  assert.equal(r.closed, 2)
  const a = s.loadTasks().find((x) => x.id === 't-a'); const b = s.loadTasks().find((x) => x.id === 't-b')
  assert.equal(a.status, 'done'); assert.equal(a.nextStep, '锁定下一步'); assert.equal(a.resultSummary, ARCHIVED_CLOSED_SUMMARY)
  assert.equal(b.status, 'done'); assert.equal(b.nextStep, ''); assert.equal(b.resultSummary, ARCHIVED_CLOSED_SUMMARY)
})

await ok('边界：部分归档/无关联/任务自身归档不动；rollover 新旧都归档才关；已 done 清旧 doneProbe 不改时间；人工重开覆盖后不反复关闭', () => {
  const s = mkStore('reconcile-edge')
  const old = T - 5000
  s.saveTasks([
    { id: 't-partial', title: '部分归档', status: 'doing', sessionKeys: ['dsh:a', 'opencode:b'], updatedAt: old },
    { id: 't-none', title: '无关联', status: 'doing', updatedAt: old },
    { id: 't-archived', title: '任务自身已归档', status: 'waiting', archived: true, sessionKeys: ['dsh:c'], updatedAt: old },
    { id: 't-done', title: '已完成的旧任务', status: 'done', resultSummary: '已交付', doneProbe: { kind: 'file', path: 'D:/x' }, sessionKeys: ['dsh:d'], updatedAt: old },
    { id: 't-roll', title: 'rollover 继承会话', status: 'doing', sessionId: 'new', sessionIds: ['old', 'new'], sessionKeys: ['dsh:old', 'dsh:new'], updatedAt: old },
    { id: 't-override', title: '人工重开', status: 'doing', sessionKeys: ['dsh:o'], archivedSessionClosedAt: T - 5000, archivedSessionClosedReason: 'linked_sessions_archived', archivedSessionManualOverrideAt: T - 4000, updatedAt: old },
  ])
  const keys = new Set(['dsh:a', 'dsh:c', 'dsh:d', 'dsh:old', 'dsh:o'])
  const r = reconcileArchivedSessionTasks(s, keys, T)
  assert.equal(r.closed, 0); assert.equal(r.markedDone, 1); assert.equal(r.changed, 1)
  let list = s.loadTasks(); const by = (id) => list.find((x) => x.id === id)
  assert.equal(by('t-partial').status, 'doing'); assert.ok(!('archivedSessionClosedAt' in by('t-partial')))
  assert.equal(by('t-none').status, 'doing'); assert.ok(!('archivedSessionClosedAt' in by('t-none')))
  assert.equal(by('t-archived').status, 'waiting'); assert.ok(!('archivedSessionClosedAt' in by('t-archived')))
  assert.equal(by('t-roll').status, 'doing'); assert.ok(!('archivedSessionClosedAt' in by('t-roll')), 'old archived + new active rollover must stay open')
  assert.equal(by('t-done').status, 'done'); assert.ok(isTaskClosedByArchivedSession(by('t-done'))); assert.ok(!('doneProbe' in by('t-done'))); assert.equal(by('t-done').updatedAt, old, 'already-done marking must not refresh updatedAt')
  const ov = by('t-override'); assert.equal(ov.status, 'doing'); assert.equal(isTaskClosedByArchivedSession(ov), false); assert.ok(!('archivedSessionClosedAt' in ov) || ov.archivedSessionClosedAt === T - 5000)
  // 新会话也归档后才关 rollover 任务
  const r2 = reconcileArchivedSessionTasks(s, new Set([...keys, 'dsh:new']), T + 10)
  assert.equal(r2.closed, 1)
  list = s.loadTasks(); const roll = list.find((x) => x.id === 't-roll')
  assert.equal(roll.status, 'done'); assert.equal(roll.archivedSessionClosedAt, T + 10)
  assert.equal(list.find((x) => x.id === 't-override').status, 'doing', 'manual override remains respected')
  // 已 done 任务再次对账幂等；人工重开的任务不因旧归档标记被重新关闭
  assert.equal(reconcileArchivedSessionTasks(s, new Set([...keys, 'dsh:new']), T + 20).changed, 0)
})

await ok('全链路过滤：心跳简报/复查块/夜间盘点/摘要/会话发现/运行时探针和工单都跳过归档关闭任务', async () => {
  const s = mkStore('filters')
  const tasks = [
    { id: 'task-active', title: '活跃任务', status: 'doing', advancePolicy: 'auto', sessionKeys: ['dsh:active'], updatedAt: T - 1000 },
    { id: 'task-pinned-closed', title: '归档待确认任务', status: 'waiting', pinnedFields: ['status'], advancePolicy: 'auto', archivedSessionClosedAt: T, updatedAt: T - 1000, nextStep: '待确认' },
    { id: 'task-paused-marked', title: '归档暂停任务', status: 'paused', pinnedFields: ['nextStep'], advancePolicy: 'auto', archivedSessionClosedAt: T, updatedAt: T - 1000, resumeProbe: { kind: 'file', path: 'D:/x' } },
    { id: 'task-done-marked', title: '归档已完成任务', status: 'done', advancePolicy: 'auto', archivedSessionClosedAt: T, updatedAt: T - 1000, doneProbe: { kind: 'file', path: 'D:/x' } },
  ]
  s.saveTasks(tasks)
  s.saveRuntime({ version: 1, updatedAt: 0, items: [
    { id: 'wk-paused', taskId: 'task-paused-marked', status: 'queued', kind: 'resume' },
    { id: 'wk-done', taskId: 'task-done-marked', status: 'queued', kind: 'verification' },
    { id: 'wk-active', taskId: 'task-active', status: 'queued', kind: 'resume' },
  ] })
  const settings = { tasks: { defaultAdvancePolicy: 'manual' } }
  const brief = buildPatrolBrief({ tasks, ledger: {}, settings, now: T })
  assert.ok(brief.includes('task-active')); assert.ok(!brief.includes('task-pinned-closed')); assert.ok(!brief.includes('归档待确认任务'))
  assert.ok(!brief.includes('task-paused-marked')); assert.ok(!brief.includes('task-done-marked'))
  assert.equal(classifyTaskAdvance(tasks[1], {}, { now: T, settings }), 'idle')
  const resume = buildResumeReviewBlock(tasks, T)
  for (const id of ['task-pinned-closed', 'task-paused-marked']) assert.ok(!resume.text.includes(id)); assert.equal(resume.waiting, 0); assert.equal(resume.paused, 0)
  const nightly = buildNightlyReconcilePrompt(tasks, T, { runId: 'r-test' })
  assert.ok(nightly.includes('task-active')); for (const id of ['task-pinned-closed', 'task-paused-marked', 'task-done-marked']) assert.ok(!nightly.includes(id))
  const summary = insightSummaryLists([{ id: 'wi:1', title: '归档项', status: 'waiting' }, { id: 'wi:2', title: '活跃项', status: 'doing' }], [
    { id: 'task-pinned-closed', insightId: 'wi:1', status: 'waiting', archivedSessionClosedAt: T },
    { id: 'task-active', insightId: 'wi:2', status: 'doing' },
  ])
  assert.equal(summary.wait.length, 0); assert.equal(summary.cont.length, 1)
  assert.ok(!linkedTaskForSession({ id: 'session-c', key: 'dsh:session-c' }, [{ id: 'task-pinned-closed', status: 'waiting', sessionKeys: ['dsh:session-c'], archivedSessionClosedAt: T }], {}))
  assert.ok(linkedTaskForSession({ id: 'active', key: 'dsh:active' }, [tasks[0]], {}))
  let probed = 0
  const stats = await sweepTaskRuntime(s, T, { probe: async () => { probed += 1; return { state: 'met', summary: 'met' } } })
  assert.equal(probed, 0, 'archived-closed tasks must not run resume/done probes'); assert.equal(stats.probed, 0); assert.equal(stats.verified, 0); assert.equal(stats.workCreated, 0)
  const rt = s.loadRuntime().items
  assert.equal(rt.find((x) => x.id === 'wk-paused').status, 'cancelled'); assert.equal(rt.find((x) => x.id === 'wk-done').status, 'cancelled'); assert.equal(rt.find((x) => x.id === 'wk-active').status, 'queued')
})

await ok('实况同步：真实读取 DSH 归档集合自动结案，pinned 标记任务不重放 pending、不被实况改状态', async () => {
  const s = mkStore('live-archive')
  setArchivedDsh(['session-live-auto', 'session-live-arch'])
  s.saveTasks([
    { id: 'task-live-auto', title: '实况同步自动结案', status: 'waiting', sessionId: 'session-live-auto', sessionKeys: ['dsh:session-live-auto'], updatedAt: T - 5000 },
    { id: 'task-live-pinned', title: '锁状态不重放', status: 'waiting', pinnedFields: ['status'], sessionId: 'session-live-arch', sessionKeys: ['dsh:session-live-arch'], pendingOwnerSig: 'old-sig', pendingOwnerText: '旧消息', pendingOwnerAt: T - 3000, updatedAt: T - 5000 },
  ])
  const settings = s.loadSettings()
  const audits = []
  const sessions = [
    { id: 'session-live-auto', key: 'dsh:session-live-auto', agent: 'dsh', title: '自动结案', updatedAt: T - 1000, state: 'done', lastUserAt: T - 2000, userSig: 'u1', lastAssistantAt: T - 1500, assistantSig: 'a1', lastAssistant: '已完成' },
    { id: 'session-live-arch', key: 'dsh:session-live-arch', agent: 'dsh', title: '锁状态', updatedAt: T - 1000, state: 'continue', lastUserAt: T - 1000, userSig: 'u2', lastAssistantAt: T - 1500, assistantSig: 'a2', lastAssistant: '老板有新要求' },
  ]
  const r = await runLiveEvidenceSync({ store: s, settings, now: T, collect: async () => ({ sessions }), audit: (e) => audits.push(e) })
  assert.equal(r.ok, true)
  const auto = s.loadTasks().find((x) => x.id === 'task-live-auto')
  const pinned = s.loadTasks().find((x) => x.id === 'task-live-pinned')
  assert.equal(auto.status, 'done'); assert.ok(isTaskClosedByArchivedSession(auto))
  assert.equal(pinned.status, 'waiting', 'pinned marker must not be changed or replayed'); assert.ok(isTaskClosedByArchivedSession(pinned)); assert.ok(pinned.archivedSessionPendingConfirm)
  assert.ok(!('pendingOwnerSig' in pinned), 'pending owner message must be cleared and never replayed'); assert.equal(pinned.latestUserText || '', '', 'archived marker task must not consume live evidence')
  assert.ok(audits.some((a) => a.type === 'archived_sessions_reconciled' && a.closed === 1 && a.pinnedPending === 1))
  assert.ok(s.loadAudit(30).some((a) => a.type === 'task_closed_by_archived_sessions' && a.taskId === 'task-live-auto'))
  const keys = await readArchivedSessionKeys()
  assert.ok(keys.has('dsh:session-live-auto') && keys.has('dsh:session-live-arch'))
})

function discoveryStore(name) {
  const s = mkStore(name)
  const cfg = s.loadSettings()
  cfg.llm = { ...cfg.llm, enabled: true, provider: '', model: '' }
  cfg.discovery = { enabled: true, hours: 24, mode: 'ask' }
  s.saveSettings(cfg)
  s.saveSuggestions({ version: 1, updatedAt: 0, lastRunAt: 0, lastRunStatus: '', lastPromptHash: '', lastOfferedDate: '', items: [] })
  s.saveDossiers({})
  s.saveHabits({ updatedAt: 0, habits: [], history: [] })
  return s
}
function fakeProactive(store, handler) {
  const calls = []
  const llm = { async complete(prompt, opts) { calls.push({ prompt, ...opts }); return await handler(calls.length, prompt, opts) } }
  return { proactive: createProactive({ store, llm }), calls }
}
const validCandidate = JSON.stringify({ title: '给家庭网络补一份设备巡检清单', why: '老板家里的设备多，例行检查能提前发现问题', evidence: '习惯：老板重视实测数据', nextStep: '列出路由器和摄像头的检查项', agent: 'dsh', relatedTaskIds: [], type: 'followup', confidence: 'medium' })

await ok('值得做：传最低推理档与超时；stop 空输出是合法 0 候选，写 version/hash 并审计 finishKind/rawLen/tokens', async () => {
  const s = discoveryStore('disc-empty')
  const { proactive, calls } = fakeProactive(s, () => ({ text: '', finishKind: 'stop', tokens: 123, provider: 'p', model: 'm' }))
  const r = await proactive.maybeRunDiscovery(T, { force: true })
  assert.equal(r.ok, true); assert.equal(r.candidates, 0); assert.equal(calls.length, 1)
  assert.equal(calls[0].reasoningEffort, 'lowest'); assert.equal(calls[0].maxTokens, 4800); assert.equal(calls[0].timeoutMs, 120000)
  const sg = s.loadSuggestions()
  assert.equal(sg.discoveryVersion, DISCOVERY_VERSION); assert.equal(sg.lastRunStatus, 'ok'); assert.ok(sg.lastPromptHash)
  const run = s.loadAudit(20).find((a) => a.type === 'discovery_run')
  assert.ok(run); assert.equal(run.status, 'ok'); assert.equal(run.candidates, 0); assert.equal(run.parsed, 0); assert.equal(run.attempts, 1)
  assert.equal(run.finishKind, 'stop'); assert.equal(run.rawLen, 0); assert.equal(run.tokens, 123); assert.equal(run.reasoningEffort, 'lowest')
  const r2 = await proactive.maybeRunDiscovery(T + 24 * 3600000) // 到期且输入未变 → 才允许 unchanged 跳过
  assert.equal(r2.skipped, 'unchanged'); assert.equal(calls.length, 1)
})

await ok('值得做：首次 max-tokens 空输出自动升到 6400 重试；成功 JSONL 正常入库且审计 attempts=2/tokens 合计', async () => {
  const s = discoveryStore('disc-retry')
  const { proactive, calls } = fakeProactive(s, (n) => n === 1
    ? { text: '', finishKind: 'max-tokens', tokens: 4800 }
    : { text: validCandidate, finishKind: 'stop', tokens: 700 })
  const r = await proactive.maybeRunDiscovery(T, { force: true })
  assert.equal(r.ok, true); assert.equal(r.candidates, 1); assert.equal(r.attempts, 2); assert.equal(r.finishKind, 'stop')
  assert.equal(calls.length, 2); assert.deepEqual(calls.map((c) => c.maxTokens), [4800, 6400])
  assert.ok(calls.every((c) => c.reasoningEffort === 'lowest' && c.timeoutMs === 120000))
  const sg = s.loadSuggestions(); assert.equal(sg.lastRunStatus, 'ok'); assert.equal(sg.discoveryVersion, 2); assert.equal(sg.items.length, 1); assert.equal(sg.items[0].status, 'pending')
  const run = s.loadAudit(20).find((a) => a.type === 'discovery_run')
  assert.equal(run.attempts, 2); assert.equal(run.parsed, 1); assert.equal(run.finishKind, 'stop'); assert.equal(run.tokens, 5500); assert.ok(run.rawLen > 0)
})

await ok('值得做：两次 max-tokens 仍无有效输出 → 失败不写成功 hash/version，审计含诊断；后续 scheduled 仍会重试并成功', async () => {
  const s = discoveryStore('disc-fail')
  let fail = true
  const { proactive, calls } = fakeProactive(s, (n) => {
    if (fail && n <= 2) return { text: '', finishKind: 'max-tokens', tokens: 4800 }
    return { text: validCandidate, finishKind: 'stop', tokens: 500 }
  })
  const r = await proactive.maybeRunDiscovery(T, { force: true })
  assert.equal(r.ok, false); assert.ok(r.error.includes('max-tokens') && r.error.includes('截断')); assert.equal(r.attempts, 2); assert.equal(calls.length, 2)
  let sg = s.loadSuggestions()
  assert.ok(sg.lastRunStatus.startsWith('error:')); assert.equal(sg.lastPromptHash, '', 'failure must not write success hash'); assert.equal(sg.discoveryVersion, undefined); assert.equal(sg.items.length, 0)
  const err = s.loadAudit(20).find((a) => a.type === 'discovery_error')
  assert.ok(err); assert.equal(err.attempts, 2); assert.equal(err.finishKind, 'max-tokens'); assert.equal(err.tokens, 9600); assert.equal(err.rawLen, 0); assert.equal(err.reasoningEffort, 'lowest')
  assert.deepEqual(err.diagnostics.map((d) => d.maxTokens), [4800, 6400]); assert.ok(err.diagnostics.every((d) => d.finishKind === 'max-tokens' && d.parsed === 0))
  assert.ok(!s.loadAudit(20).some((a) => a.type === 'discovery_run'))
  fail = false
  const r2 = await proactive.maybeRunDiscovery(T + 10 * 60 * 1000, { scheduled: true })
  assert.equal(r2.ok, true); assert.equal(r2.candidates, 1); assert.equal(calls.length, 3)
  sg = s.loadSuggestions(); assert.equal(sg.lastRunStatus, 'ok'); assert.ok(sg.lastPromptHash); assert.equal(sg.discoveryVersion, 2); assert.equal(sg.items.length, 1)
})

await ok('值得做：stop 但非空不可解析文本不会静默 ok → 重试一次后报错', async () => {
  const s = discoveryStore('disc-badtext')
  const { proactive, calls } = fakeProactive(s, () => ({ text: '这不是合法的 JSON 行，只是普通说明', finishKind: 'stop', tokens: 321 }))
  const r = await proactive.maybeRunDiscovery(T, { force: true })
  assert.equal(r.ok, false); assert.ok(r.error.includes('没有合法 JSON Lines')); assert.equal(calls.length, 2)
  const sg = s.loadSuggestions(); assert.ok(sg.lastRunStatus.startsWith('error:')); assert.equal(sg.lastPromptHash, ''); assert.equal(sg.items.length, 0)
  const err = s.loadAudit(20).find((a) => a.type === 'discovery_error')
  assert.ok(err); assert.equal(err.attempts, 2); assert.equal(err.finishKind, 'stop'); assert.ok(err.rawLen > 0); assert.ok(err.diagnostics.every((d) => d.parsed === 0 && d.rawLen > 0)); assert.equal(err.tokens, 642)
})

await ok('值得做：旧版无 discoveryVersion 的假 ok/hash 不再被 unchanged 跳过，首次用修复版实际评审', async () => {
  const s = discoveryStore('disc-legacy')
  const { proactive, calls } = fakeProactive(s, () => ({ text: validCandidate, finishKind: 'stop', tokens: 200 }))
  const r1 = await proactive.maybeRunDiscovery(T, { force: true })
  assert.equal(r1.ok, true); assert.equal(calls.length, 1)
  const sg = s.loadSuggestions(); delete sg.discoveryVersion; sg.lastRunStatus = 'ok'; s.saveSuggestions(sg)
  const r2 = await proactive.maybeRunDiscovery(T, { scheduled: true })
  assert.notEqual(r2.skipped, 'unchanged'); assert.equal(calls.length, 2, 'legacy cache must not suppress first fixed-version run')
  assert.equal(s.loadSuggestions().discoveryVersion, DISCOVERY_VERSION)
  const r3 = await proactive.maybeRunDiscovery(T + 60 * 1000, { scheduled: true })
  assert.equal(r3.skipped, 'unchanged'); assert.equal(calls.length, 2, 'same-version successful unchanged input still skips')
})

await ok('值得做：归档会话关闭/待确认任务不出现在发现输入与关联任务里', async () => {
  const s = discoveryStore('disc-marker')
  s.saveTasks([
    { id: 'task-disc-open', title: '活跃开放任务', status: 'doing', nextStep: '继续推进', updatedAt: T - 1000 },
    { id: 'task-disc-closed', title: '归档待确认隐藏任务', status: 'waiting', pinnedFields: ['status'], nextStep: ARCHIVED_CLOSED_PENDING_NOTICE, archivedSessionClosedAt: T, updatedAt: T - 1000 },
  ])
  const { proactive, calls } = fakeProactive(s, () => ({ text: '', finishKind: 'stop', tokens: 10 }))
  await proactive.maybeRunDiscovery(T, { force: true })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].prompt.includes('task-disc-open'))
  assert.ok(!calls[0].prompt.includes('task-disc-closed')); assert.ok(!calls[0].prompt.includes('归档待确认隐藏任务'))
})

console.log(`archived-sessions tests passed: ${passed}`)
