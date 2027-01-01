import './isolate-env.mjs'
// Render smoke test: mount the client Panel in jsdom with a fake host
// connection and check that onboarding + v4 tabs render without throwing.
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost' })
Object.defineProperty(dom.window.navigator, 'language', { value: 'zh-CN', configurable: true })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.HTMLElement = dom.window.HTMLElement
globalThis.IS_REACT_ACT_ENVIRONMENT = true
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })

let def = null
dom.window.__ModuleLoader__ = { load(d) { def = d } }
await import('../client.js')
assert.ok(def, 'client module loaded')

const mod = def.factory((name) => { assert.equal(name, 'react'); return React })
let Panel = null
function makeCtx(dataFn, failEndpoint = '') {
  return {
    get(name) { return name === 'connection' ? { rpc: { call: async (_path, _api, payload) => (payload?.endpoint === failEndpoint ? { ok: false, error: { message: 'simulated audit failure' } } : { ok: true, value: dataFn() }) } } : undefined },
    slots: { inject: (_slot, cb) => cb(), register: (opts, comp) => { if (opts.name === 'main' || opts.name === 'plugins.bundle.config') Panel = comp; return () => {} } },
  }
}

function overview(onboardingDone = false, onboardingStage) {
  const stage = onboardingStage || (onboardingDone ? 'ready' : 'welcome')
  return {
    settings: {
      enabled: true,
      llm: { enabled: true, dailyBudget: 0, provider: '', model: '' },
      channels: { sessionId: 'session-x', newSessionCwd: '' },
      onboardingDone, onboardingStage: stage, analysisRange: '7d', tasks: { stallDays: 5 },
      sync: { enabled: false, url: '', token: '', user: '', intervalMinutes: 5 },
      discovery: { enabled: true, hours: 24, mode: 'ask' },
      backup: { enabled: onboardingDone, dir: 'D:\\DSH Workspace\\dsh-dazongguan-backups', dailyAt: '03:00' },
    },
    state: { lastRunAt: Date.now(), lastRunSummary: '已唤醒大总管（心跳巡检）', llmTokensToday: 10, triggerLastRun: { E2: Date.now() } },
    events: [],
    triggers: [
      { id: 'E2', name: '心跳巡检', kind: 'schedule', schedule: { type: 'interval', minutes: 60 }, action: 'A1', level: 'L1', enabled: true, builtin: true },
      { id: 'E6', name: '任务与会话巡检', kind: 'task', schedule: { type: 'interval', minutes: 5 }, params: { watch: 'all', checks: { pending: true, jobs: true, board: true } }, action: 'A1', level: 'L1', enabled: true, builtin: true },
    ],
    tasks: onboardingDone ? [
      { id: 'task-1', title: '测试任务', status: 'doing', nextStep: '下一步', notes: '大总管备注：测试备注内容' + '；历史记录'.repeat(60) + '；尾部最新采纳参考', source: 'insight', agent: 'opencode', insightId: 'wi:1' },
      {
        id: 'task-live-1', title: '实况任务', status: 'doing', nextStep: '看板下一步', source: 'insight', agent: 'dsh', insightId: 'wi:live-1',
        advancePolicy: 'auto', effectiveAdvancePolicy: 'auto', pinnedFields: ['status'],
        syncConflict: { fields: ['status'], observedNextStep: '实况建议下一步', at: Date.now() - 30000 },
        pendingOwnerSig: 'pending-sig', pendingOwnerText: '待重放的老板消息', pendingOwnerAt: Date.now() - 20000,
        observedState: 'continue', observedResult: '实况最新进展', observedNextStep: '实况建议下一步', observedAt: Date.now() - 60000,
        latestUserAt: Date.now() - 120000, latestUserText: '老板新要求', latestAssistantAt: Date.now() - 60000, latestAssistantText: '助手已开始处理',
        liveAt: Date.now() - 60000, liveTurnState: 'running', latestActivityAt: Date.now() - 60000, progressNote: '实况最新进展', progressAt: Date.now() - 60000,
      },
      {
        id: 'task-amb-1', title: '共享会话歧义任务', status: 'waiting', nextStep: '等老板拍板', source: 'insight', agent: 'dsh', insightId: 'wi:amb-1', archivedSessionPendingConfirm: true,
        syncConflict: { fields: ['status', 'nextStep'], ambiguous: true, sessionKey: 'dsh:session-shared', observedNextStep: '等老板拍板', at: Date.now() - 10000 },
      },
      {
        id: 'task-edge-1', title: '边界任务', status: 'doing', nextStep: '边界下一步', source: 'insight', agent: 'dsh', insightId: 'wi:edge-1',
        syncConflict: { fields: [], observedNextStep: '' }, pendingOwnerText: '残留文本但无 sig', observedResult: '   ', progressNote: '真实进展', latestActivityAt: Infinity, latestUserAt: 1234567890,
      },
      {
        id: 'task-edge-2', title: '未来时间任务', status: 'doing', nextStep: '未来下一步', source: 'insight', agent: 'dsh', insightId: 'wi:edge-2',
        observedResult: '未来实况', latestActivityAt: Date.now() + 365 * 86400000,
      },
      { id: 'task-mesh-t_x', title: '派活任务', status: 'waiting', nextStep: '正在执行（opencode）', source: 'dispatch', agent: 'opencode', meshTaskId: 't_x', resultSummary: '派活结果摘要' },
      { id: 'task-2', title: '待验收任务', status: 'review', nextStep: '', source: 'insight', agent: 'hermes', insightId: 'wi:2' },
      { id: 'task-3', title: '暂停任务', status: 'paused', resumeWhen: '等摄像头到货', nextStep: '到货前不推进', source: 'insight', agent: 'opencode', insightId: 'wi:3' },
      { id: 'task-watch-check-1', title: '查看：测试关注', status: 'done', archived: true, source: 'watch-check', agent: '大总管', resultSummary: '无新变化' },
      { id: 'task-proactive-1', title: '主动建议任务', status: 'done', source: 'proactive', agent: '大总管', notes: '来自主动建议：补一份验证说明', resultSummary: '已采纳处理', observedResult: '主动建议已完成', liveTurnState: 'running', latestActivityAt: Date.now() - 60000 },
    ] : [],
    dossiers: onboardingDone ? {
      'task-1': {
        taskId: 'task-1', title: '测试任务', origin: '老板要做测试任务', requirements: '把测试做完', design: '用测试框架', changes: '2026-12-23 已跑通前半',
        criteria: [{ text: 'npm test 全绿', check: 'auto' }, { text: '老板看画面是否合格', check: 'boss' }],
        sources: ['README.md', 'session-x'], updatedAt: Date.now(),
      },
    } : {},
    digests: [], counts: { inbox: 0, new: 0, awaiting: 0 },
    llm: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }, dataDir: 'C:/x', running: false,
    ledger: onboardingDone ? { generatedAt: Date.now(), days: 7, sessionCount: 3, agents: { dsh: 1, opencode: 2 }, job: null, roster: { generatedAt: Date.now(), agents: [ { id: 'dsh', label: 'DSH', sessions: 1, usedFor: '主动巡检与插件开发', lastAt: Date.now(), projects: ['DSH Workspace'], roles: [{ id: 'cordis', sessions: 1, isSub: false, usedFor: '大总管插件' }] }, { id: 'opencode', label: 'opencode', sessions: 2, usedFor: '主力编程开发', lastAt: Date.now(), projects: ['i-want-to-be-god'], roles: [{ id: 'game-build', sessions: 2, isSub: true, usedFor: '按规划执行开发' }] } ] }, items: [
      { id: 'wi:1', title: '测试工作项', summary: '在做某件工作', status: 'continue', suggestion: '继续推进', agents: ['dsh', 'opencode'], roles: ['game-build'], sessionCount: 3, recentAt: Date.now(), samples: ['在写代码'], nextSteps: ['下一步'] },
      { id: 'wi:2', title: '已完成工作项', summary: '做完了', status: 'done', archiveReady: true, agents: ['opencode'], sessionCount: 1, recentAt: Date.now() },
      { id: 'wi:3', title: '等待中的工作项', summary: '等用户确认', status: 'waiting', agents: ['dsh'], sessionCount: 1, recentAt: Date.now() },
    ] } : undefined,
    habits: onboardingDone ? { updatedAt: Date.now(), habits: [{ id: 'h:1', kind: 'agent-role', statement: '习惯用 opencode 做编程', evidence: '依据', confidence: 'high', status: 'active' }] } : undefined,
    watches: onboardingDone ? { version: 1, seeded: true, items: [{ id: 'w:price', topic: '16GB 内存 / 1TB SSD 价格', sources: '京东 / 淘宝 / 闲鱼 搜索', condition: '低于 600 元或明显变动才说', frequency: 'daily', at: '09:00', weekday: 1, agent: '', enabled: true, origin: 'insight', evidence: '多次查内存和 SSD 价格', lastResult: '今天价格没变', lastResultAt: Date.now(), lastWorthTelling: false, lastWorthDoing: false, lastError: '' }] } : { version: 1, seeded: false, items: [] },
    suggestions: { version: 1, pausedUntil: Date.now() + 3600000, items: [
      { id: 'sg:render-1', title: '给联机 devtunnel 做存活复核', why: '最近没有看到验证记录', evidence: '任务下一步', status: 'offered', createdAt: Date.now() - 60000, offeredAt: Date.now() - 30000, notifiedAt: Date.now() - 30000 },
      { id: 'sg:render-2', title: '补一条自动采纳任务', why: '示例', evidence: '测试', status: 'accepted', auto: true, createdAt: Date.now() - 120000, autoAt: Date.now() - 100000 },
    ] },
    backup: { enabled: onboardingDone, dir: 'D:\\DSH Workspace\\dsh-dazongguan-backups', dailyAt: '03:00', categories: [
      { id: 'dazongguan', label: '大总管数据' }, { id: 'dsh', label: 'DSH 数据' }, { id: 'opencode', label: 'opencode 数据' }, { id: 'hermes', label: 'Hermes 数据' }, { id: 'mnemon', label: 'Mnemon 数据' },
    ], snapshots: onboardingDone ? [{ id: '20261225T070000000Z', createdAt: Date.now() - 3600000, type: 'full', fileCount: 42, totalBytes: 1024 * 1024 }] : [], totalSnapshots: onboardingDone ? 1 : 0, objectBytes: 524288, running: false, progress: null, lastAttemptAt: onboardingDone ? Date.now() - 3500000 : 0, lastAttemptOk: true, lastError: '', nextDueAt: Date.now() + 86400000, due: false, lastRestore: null, autoRestartSupported: true },
  }
}

// 1) onboarding view (v4: just pick the insight range)
mod.apply(makeCtx(() => overview(false)))
let root = createRoot(document.getElementById('root'))
await act(async () => { root.render(React.createElement(Panel)) })
await new Promise((r) => setTimeout(r, 80))
let text = document.getElementById('root').textContent
assert.ok(text.includes('大总管'), 'title rendered')
assert.ok(text.includes('欢迎使用大总管'), 'onboarding rendered')
assert.ok(text.includes('先看多久的会话'), 'onboarding range question rendered')
  assert.ok(text.includes('开始了解我'), 'onboarding start button rendered')
  assert.ok(text.includes('必须先「了解你」'), 'onboarding explains mandatory get-to-know-you stage')
assert.ok(!text.includes('A4'), 'legacy A4 action not shown in onboarding')
console.log('render ok (onboarding):', text.slice(0, 70).replace(/\s+/g, ' '))

// 1b) learning view: fixed wait + live progress, normal tabs hidden until ready
await act(async () => { root.unmount() })
const learningData = overview(true, 'learning')
learningData.ledger = { ...learningData.ledger, items: [], job: { status: 'running', phase: 'summarize', done: 3, total: 10 } }
mod.apply(makeCtx(() => learningData))
root = createRoot(document.getElementById('root'))
await act(async () => { root.render(React.createElement(Panel)) })
await new Promise((r) => setTimeout(r, 80))
text = document.getElementById('root').textContent
assert.ok(text.includes('我正在了解你') && text.includes('30%') && text.includes('已看 3/10 个会话'), 'learning progress screen rendered')
assert.ok(text.includes('请稍等，我还在了解你') && text.includes('了解报告'), 'learning wait message and report promise rendered')
assert.ok(!text.includes('立即巡检'), 'work tabs hidden while learning')
console.log('render ok (learning):', text.slice(0, 70).replace(/\s+/g, ' '))

// 2) loaded view: default tab is tasks with dossiers
await act(async () => { root.unmount() })
mod.apply(makeCtx(() => overview(true)))
root = createRoot(document.getElementById('root'))
await act(async () => { root.render(React.createElement(Panel)) })
await new Promise((r) => setTimeout(r, 80))
text = document.getElementById('root').textContent
assert.ok(text.includes('项目进度表'), 'tasks tab rendered by default')
const rootEl = document.getElementById('root').firstElementChild
assert.equal(rootEl.style.overflowY, 'auto', 'panel root scrolls vertically when content overflows')
assert.ok(/max-height:\s*calc\((?:100vh - 88px|-88px \+ 100vh)\)/.test(rootEl.getAttribute('style') || ''), 'panel uses full available height and stays scrollable')
assert.ok(rootEl.classList.contains('dzg-panel'), 'scoped visual system root class rendered')
assert.ok(rootEl.querySelector('style').textContent.includes('.dzg-panel input[type="checkbox"].dzg-switch'), 'theme-scoped style sheet (checkbox reset + switch) rendered')
assert.ok(rootEl.querySelectorAll('.dzg-task-row').length > 0, 'task rows use styled hover row class')
assert.ok(text.includes('进度 / 说明'), 'expanded progress table rendered by default')
assert.ok(text.includes('已暂停'), 'paused category rendered')
assert.ok(text.includes('等摄像头到货'), 'paused resumeWhen rendered')
assert.ok(text.includes('测试任务'), 'insight task rendered')
assert.ok(text.includes('默认等用户手动推进，只有有效 auto 任务自动推进'), 'task page hint matches default manual policy')
assert.ok(text.includes('最新实况：实况最新进展') && text.includes('实况建议下一步：实况建议下一步'), 'live evidence fields rendered on task board')
assert.ok(text.includes('老板最新说') && text.includes('老板新要求'), 'latest owner message rendered on task board')
assert.ok(text.includes('助手最新') && text.includes('助手已开始处理'), 'latest assistant message rendered on task board')
assert.ok(text.includes('📡 实况') && text.includes('进行中'), 'live evidence header and live turn state rendered')
assert.ok(text.includes('活动 ') && /\d{2}-\d{2} \d{2}:\d{2}/.test(text), 'latest activity time rendered in timeline column')
assert.ok(text.includes('锁定冲突待确认') && text.includes('已锁定字段：status'), 'pinned conflict and locked fields rendered')
assert.ok(text.includes('待重放老板消息') && text.includes('待重放的老板消息'), 'pending owner replay rendered')
assert.ok(text.includes('看板待核实：同一会话关联多个未完成任务'), 'ambiguous shared-session banner rendered')
assert.ok(text.includes('关联会话已归档，待确认是否完成（状态被锁定，未自动改动）'), 'archived-session pending confirmation badge rendered')
const edgeRow = [...document.querySelectorAll('.dzg-task-row')].find((r) => r.textContent.includes('边界任务'))
assert.ok(edgeRow, 'edge task row rendered')
assert.ok(edgeRow.textContent.includes('真实进展'), 'whitespace observedResult falls back to progressNote')
assert.ok(!edgeRow.textContent.includes('NaN-NaN'), 'non-finite timestamp does not render NaN')
assert.ok(!edgeRow.textContent.includes('20798 天前'), 'seconds timestamp is normalised instead of rendered as 1970/20798 days')
assert.ok(!edgeRow.textContent.includes('锁定冲突待确认') && !edgeRow.textContent.includes('已锁定字段'), 'empty syncConflict object is not rendered as pinned conflict')
assert.ok(!edgeRow.textContent.includes('待重放老板消息'), 'stale pendingOwnerText without pendingOwnerSig is not rendered')
const futureRow = [...document.querySelectorAll('.dzg-task-row')].find((r) => r.textContent.includes('未来时间任务'))
assert.ok(futureRow && futureRow.textContent.includes('时间异常') && !futureRow.textContent.includes('刚刚'), 'far-future timestamp shows time anomaly instead of just now')
assert.ok(text.includes('了解你'), 'insight badge rendered')
assert.ok(text.includes('派活'), 'dispatch badge rendered')
assert.ok(text.includes('派活结果摘要'), 'dispatch result rendered')
assert.ok(text.includes('大总管备注：测试备注内容'), 'task notes rendered on the task board')
assert.ok(text.includes('尾部最新采纳参考'), 'long task notes keep the newest tail visible')
assert.ok(!text.includes('查看：测试关注'), 'archived routine watch-check task hidden from task page')
assert.ok(text.includes('任务档案'), 'dossier summary rendered')
assert.ok(text.includes('【初衷】老板要做测试任务'), 'dossier origin rendered')
assert.ok(text.includes('老板看画面是否合格'), 'dossier criteria rendered')
assert.ok(text.includes('未建档'), 'no-dossier hint rendered')
assert.ok(text.includes('待你验收'), 'review column rendered')
assert.ok(![...document.querySelectorAll('button')].some((b) => b.textContent.includes('收件箱')), 'inbox tab removed')
assert.ok(text.includes('立即巡检'), 'scan now button kept')
// 分类可展开/收起：全部收起后表格头消失，汇总行仍在（含数量与预览）；全部展开恢复
const foldAll = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '全部收起')
assert.ok(foldAll, 'collapse-all button exists')
await act(async () => { foldAll.click() })
await new Promise((r) => setTimeout(r, 30))
text = document.getElementById('root').textContent
assert.ok(!text.includes('进度 / 说明'), 'tables hidden after collapse all')
assert.ok(text.includes('已暂停') && text.includes('等摄像头到货'), 'collapsed summary still shows category count + preview')
const openAll = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '全部展开')
assert.ok(openAll, 'expand-all button exists')
await act(async () => { openAll.click() })
await new Promise((r) => setTimeout(r, 30))
text = document.getElementById('root').textContent
assert.ok(text.includes('进度 / 说明'), 'tables shown after expand all')
assert.ok(text.includes('主动建议任务') && text.includes('主动建议'), 'proactive-source task badge rendered')
const doneLiveRow = [...document.querySelectorAll('.dzg-task-row')].find((r) => r.textContent.includes('主动建议任务'))
assert.ok(doneLiveRow && doneLiveRow.textContent.includes('主动建议已完成') && !doneLiveRow.textContent.includes('进行中'), 'done task does not show stale running turn state')
assert.ok([...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '归档'), 'done task has an archive button')
assert.ok([...document.querySelectorAll('button')].some((b) => b.textContent.includes('归档全部已完成')), 'bulk archive control for completed tasks rendered')
console.log('render ok (tasks):', text.slice(0, 90).replace(/\s+/g, ' '))

// 3) insight tab
const insightBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '了解你')
assert.ok(insightBtn, 'insight tab button exists')
await act(async () => { insightBtn.click() })
await new Promise((r) => setTimeout(r, 40))
text = document.getElementById('root').textContent
assert.ok(text.includes('测试工作项'), 'ledger item rendered')
assert.ok(text.includes('用户习惯'), 'habits rendered')
assert.ok(text.includes('习惯用 opencode 做编程'), 'habit statement rendered')
assert.ok(text.includes('按编号排列'), 'habits numbered hint rendered')
assert.ok(text.includes('Agent 分工'), 'habit kind label rendered')
assert.ok(text.includes('置信度 high'), 'habit confidence rendered')
assert.ok(document.querySelectorAll('div').length > 0, 'dom ok')
assert.ok(text.includes('可归档'), 'archive-ready label rendered')
assert.ok(text.includes('看多久的会话'), 'insight range selector rendered')
assert.ok(text.includes('等你决定 / 待验收'), 'waiting bucket rendered (by task board status)')
assert.ok(text.includes('已暂停（等条件/等硬件/等结果）'), 'paused ledger bucket rendered')
assert.ok(text.includes('⏸ 恢复条件：等摄像头到货'), 'paused ledger resumesWhen rendered')
assert.ok(text.includes('Agent 一览'), 'agent roster rendered')
assert.ok(text.includes('game-build'), 'subagent rendered')
assert.ok(text.includes('按规划执行开发'), 'subagent usedFor rendered')
console.log('render ok (insight):', text.slice(0, 90).replace(/\s+/g, ' '))

// 3b) watches tab: configuration/view page only (topic / where / condition / frequency / result)
const watchesBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '关注')
assert.ok(watchesBtn, 'watches tab button exists')
await act(async () => { watchesBtn.click() })
await new Promise((r) => setTimeout(r, 40))
text = document.getElementById('root').textContent
assert.ok(text.includes('外部关注'), 'watches page heading rendered')
assert.ok(text.includes('16GB 内存 / 1TB SSD 价格'), 'watch topic rendered')
assert.ok(text.includes('去哪里看：京东 / 淘宝 / 闲鱼 搜索'), 'watch sources rendered')
assert.ok(text.includes('什么情况值得说：低于 600 元或明显变动才说'), 'watch condition rendered')
assert.ok(text.includes('每天 09:00'), 'watch frequency rendered')
assert.ok(text.includes('首次了解你自动生成'), 'auto-generated origin badge rendered')
assert.ok(text.includes('依据：多次查内存和 SSD 价格'), 'watch evidence rendered')
assert.ok(text.includes('上次查看') && text.includes('今天价格没变'), 'last check result rendered')
assert.ok(text.includes('新增关注') && text.includes('新增关注'), 'add watch button rendered')
const addWatchBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '新增关注')
await act(async () => { addWatchBtn.click() })
await new Promise((r) => setTimeout(r, 30))
text = document.getElementById('root').textContent
assert.ok(text.includes('保存关注') && text.includes('去哪里看'), 'watch add form rendered')
assert.ok(text.includes('建议谁去看（只提示大总管，不会自动派活）'), 'watch checker field clearly labeled as hint only')
console.log('render ok (watches):', text.slice(0, 90).replace(/\s+/g, ' '))

// 4) triggers tab (no custom watch/social form anymore)
const trigBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '触发规则')
assert.ok(trigBtn, 'triggers tab button exists')
await act(async () => { trigBtn.click() })
await new Promise((r) => setTimeout(r, 40))
text = document.getElementById('root').textContent
assert.ok(text.includes('心跳巡检'), 'E2 heartbeat rendered')
assert.ok(text.includes('自动运行的暂停/工作单复查块只带有效 auto 且非歧义的暂停任务与到期工作单'), 'E2 trigger description matches effective-auto gating')
assert.ok([...document.querySelectorAll('input[type="number"]')].some((i) => i.value === '60'), 'trigger cadence editable and rendered')
assert.ok(!text.includes('添加自定义事件'), 'legacy custom watch/social form removed')
console.log('render ok (triggers):', text.slice(0, 90).replace(/\s+/g, ' '))

// 5) logs tab
const logsBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('运行日志'))
assert.ok(logsBtn, 'logs tab button exists')
await act(async () => { logsBtn.click() })
await new Promise((r) => setTimeout(r, 40))
text = document.getElementById('root').textContent
assert.ok(text.includes('运行状态'), 'logs tab rendered')
console.log('render ok (logs):', text.slice(0, 90).replace(/\s+/g, ' '))

// 6) settings tab (v4: no rhythm/interval, default action or authorization legacy controls)
const cfgBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '设置')
assert.ok(cfgBtn, 'settings tab button exists')
await act(async () => { cfgBtn.click() })
await new Promise((r) => setTimeout(r, 40))
text = document.getElementById('root').textContent
assert.ok(text.includes('模型 / LLM'), 'LLM card rendered')
assert.ok(text.includes('主动建议 · 值得做的事'), 'proactive discovery settings card rendered')
assert.ok(text.includes('每晚维护') && text.includes('启用每晚维护') && text.includes('开始时间（本地，HH:MM）') && text.includes('立即维护'), 'nightly maintenance card rendered with one schedule/status/manual trigger')
assert.ok(!text.includes('多久找一次（小时，24=每天）') && !text.includes('复盘间隔（小时，1–168）'), 'independent discovery/experience interval configs removed from UI')
assert.ok(text.includes('发现后怎么处理'), 'discovery mode select rendered')
assert.ok(text.includes('先提一嘴（默认，不调研不动手）') && text.includes('主动调研（先只读查清再汇报）') && text.includes('主动做（直接调研并推进；外部副作用仍先问）'), 'three discovery modes rendered')
assert.ok(text.includes('发现几条合格的就立即全部提，不限条数，不再等心跳'), 'no daily cap + immediate hint rendered')
assert.ok(text.includes('任务巡检') && text.includes('多久没进展算卡住（天，1–30，看板巡检）') && text.includes('只针对有效“自动推进”且无歧义的待办/进行中任务') && text.includes('E2 心跳对有效 auto 的 doing 任务超 6 小时'), 'stalled threshold setting rendered with accurate board/E2 auto-only scope')
assert.ok(text.includes('最近建议') && text.includes('给联机 devtunnel 做存活复核') && text.includes('等您决定'), 'recent suggestions rendered')
assert.ok(text.includes('已暂停至') && text.includes('恢复主动建议'), 'suggestion pause state and resume button rendered')
assert.ok(text.includes('采纳') && text.includes('不做'), 'offered suggestion has accept/reject controls')
assert.ok(text.includes('不做（已自动采纳）'), 'auto-accepted suggestion can still be rejected from the panel')
assert.ok(text.includes('同步用户自己创建的规则、任务和画像'), 'sync description matches actual synced scope')
assert.ok(!text.includes('通知 Webhook') && !text.includes('IM Webhook'), 'legacy webhook fields removed from settings UI')
assert.ok(text.includes('大总管会话 Session ID'), 'session card rendered')
assert.ok(text.includes('Windows 通知弹窗'), 'active Windows toast setting surfaced in the panel')
assert.ok(text.includes('跨设备同步'), 'sync card rendered (advanced)')
assert.ok(text.includes('保存设置'), 'save button rendered')
assert.ok(text.includes('Agent 数据备份') && text.includes('启用 Agent 数据备份（默认关闭）'), 'backup card and default-off switch rendered')
assert.ok(text.includes('备份存放目录') && text.includes('每天几点做增量'), 'backup folder and daily time fields rendered')
assert.ok(text.includes('旧备份永不自动删') && text.includes('当前 Windows 用户可读'), 'owner-only credential + never-delete hints rendered')
assert.ok(text.includes('立即备份'), 'manual backup button rendered')
assert.ok(text.includes('一键还原（按类别勾选）') && text.includes('还原所选类别并重启 DSH'), 'category restore controls rendered')
assert.ok(text.includes('大总管数据') && text.includes('DSH 数据') && text.includes('opencode 数据') && text.includes('Hermes 数据') && text.includes('Mnemon 数据'), 'all five restore categories rendered')
const switchEls = [...document.querySelectorAll('input[type="checkbox"].dzg-switch')]
assert.ok(switchEls.length >= 2, 'main settings use rendered toggle switches (Dazongguan + backup)')
assert.ok(switchEls.some((el) => el.checked), 'backup switch reflects enabled fixture state')
assert.ok(rootEl.querySelectorAll('details.dzg-fold').length >= 2, 'long backup safety notes are in collapsible fold, advanced section folded too')
assert.ok(!text.includes('巡检节律'), 'legacy rhythm card removed')
assert.ok(!text.includes('A4 工具动作'), 'legacy A4 action removed')
console.log('render ok (settings):', text.slice(0, 90).replace(/\s+/g, ' '))

await act(async () => { root.unmount() })

// 7) 刷新按钮重载设置表单：外部改过的设置不能显示旧值（否则保存会把旧值写回）
let budget = 0
mod.apply(makeCtx(() => { const o = overview(true); o.settings.llm.dailyBudget = budget; return o }))
root = createRoot(document.getElementById('root'))
await act(async () => { root.render(React.createElement(Panel)) })
await new Promise((r) => setTimeout(r, 80))
const cfgBtn2 = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '设置')
assert.ok(cfgBtn2, 'settings tab exists on reloaded panel')
await act(async () => { cfgBtn2.click() })
await new Promise((r) => setTimeout(r, 30))
const budgetInput = () => [...document.querySelectorAll('input[type="number"]')].find((i) => i.value === String(budget))
assert.ok(budgetInput(), 'initial budget value rendered from settings')
budget = 4321
const refreshBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '刷新')
assert.ok(refreshBtn, 'refresh button exists')
await act(async () => { refreshBtn.click() })
await new Promise((r) => setTimeout(r, 80))
assert.ok(budgetInput(), 'settings form refreshed from server after clicking refresh')
console.log('render ok (settings refresh)')
await act(async () => { root.unmount() })

// 8) 运行日志加载失败要在日志页显示错误，而不是静默显示空白提示
mod.apply(makeCtx(() => overview(true), 'audit.list'))
root = createRoot(document.getElementById('root'))
await act(async () => { root.render(React.createElement(Panel)) })
await new Promise((r) => setTimeout(r, 80))
const logsBtn3 = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '运行日志')
assert.ok(logsBtn3, 'logs tab exists for failure path')
await act(async () => { logsBtn3.click() })
await new Promise((r) => setTimeout(r, 80))
const logsError = document.getElementById('root').textContent
assert.ok(logsError.includes('simulated audit failure'), 'audit load error is rendered in the logs tab')
await act(async () => { root.unmount() })
console.log('render ok (logs failure)')
console.log('render smoke done')
process.exit(0)
