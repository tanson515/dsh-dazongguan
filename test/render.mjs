// Render smoke test: mount the client Panel in jsdom with a fake host
// connection and check that onboarding and the inbox render without throwing.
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
function makeCtx(dataFn) {
  return {
    get(name) { return name === 'connection' ? { rpc: { call: async () => ({ ok: true, value: dataFn() }) } } : undefined },
    slots: { inject: (_slot, cb) => cb(), register: (opts, comp) => { if (opts.name === 'main' || opts.name === 'plugins.bundle.config') Panel = comp; return () => {} } },
  }
}

function overview(onboardingDone = false) {
  return {
    settings: {
      enabled: true, intervalMinutes: 60, dailyLimit: 0,
      quiet: { enabled: false, start: '23:00', end: '08:00' },
      llm: { enabled: true, dailyBudget: 0, provider: '', model: '' },
      interests: ['AI', '开源'],
      sources: {
        hackerNews: true, session: true, rss: [],
        mail: { enabled: false, host: 'imap.qq.com', port: 993, secure: true, user: '', mailbox: 'INBOX', maxMessages: 20, lookbackDays: 3, keywords: [], readMode: 'headers', smtpHost: '', smtpPort: 465, smtpSecure: true, hasPass: false },
        social: { weibo: false, zhihu: false, bilibili: false, reddit: false, x: false },
      },
      levels: { L0: 'auto', L1: 'auto', L2: 'auto', L3: 'confirm', L4: 'deny' },
      channels: { inbox: true, sessionId: '', notifyWebhook: '', imWebhook: '', newSessionCwd: '' },
      onboardingDone, analysisRange: '7d', defaultAction: 'A0',
      sync: { enabled: false, url: '', token: '', user: '', intervalMinutes: 5 },
    },
    state: { lastRunAt: Date.now(), lastRunSummary: '巡检：新增 2 条', sourceErrors: {}, llmTokensToday: 10 },
    events: onboardingDone ? [
      { id: 'ev:1', kind: 'mail', title: '测试邮件', summary: '来自 张三', source: '邮件', status: 'new', foundAt: Date.now(), score: 3 },
      { id: 'ev:2', kind: 'hn', title: 'Show HN: 测试', summary: '100 分', source: 'Hacker News', status: 'awaiting_confirm', foundAt: Date.now(), score: 2 },
    ] : [],
    triggers: [{ id: 'E1', name: '每日晨间巡检', kind: 'schedule', schedule: { type: 'daily', time: '09:00' }, action: 'A1', level: 'L1', enabled: true, builtin: true }],
    tasks: onboardingDone ? [{ id: 'task-1', title: '测试任务', status: 'todo', nextStep: '下一步', source: 'insight', agent: 'opencode' }, { id: 'task-mesh-t_x', title: '派活任务', status: 'doing', nextStep: '正在执行（opencode）', source: 'dispatch', agent: 'opencode', meshTaskId: 't_x', resultSummary: '派活结果摘要' }] : [],
    digests: [], counts: { inbox: onboardingDone ? 2 : 0, new: 1, awaiting: 1 },
    llm: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }, dataDir: 'C:/x', running: false,
    ledger: onboardingDone ? { generatedAt: Date.now(), days: 7, sessionCount: 3, agents: { dsh: 1, opencode: 2 }, job: null, roster: { generatedAt: Date.now(), agents: [ { id: 'dsh', label: 'DSH', sessions: 1, usedFor: '主动巡检与插件开发', lastAt: Date.now(), projects: ['DSH Workspace'], roles: [{ id: 'cordis', sessions: 1, isSub: false, usedFor: '大总管插件' }] }, { id: 'opencode', label: 'opencode', sessions: 2, usedFor: '主力编程开发', lastAt: Date.now(), projects: ['i-want-to-be-god'], roles: [{ id: 'game-build', sessions: 2, isSub: true, usedFor: '按规划执行开发' }] } ] }, items: [
      { id: 'wi:1', title: '测试工作项', summary: '在做某件工作', status: 'continue', suggestion: '继续推进', agents: ['dsh', 'opencode'], roles: ['game-build'], sessionCount: 3, recentAt: Date.now(), samples: ['在写代码'], nextSteps: ['下一步'] },
      { id: 'wi:2', title: '已完成工作项', summary: '做完了', status: 'done', archiveReady: true, agents: ['opencode'], sessionCount: 1, recentAt: Date.now() },
      { id: 'wi:3', title: '等待中的工作项', summary: '等用户确认', status: 'waiting', agents: ['dsh'], sessionCount: 1, recentAt: Date.now() },
    ] } : undefined,
    habits: onboardingDone ? { updatedAt: Date.now(), habits: [{ id: 'h:1', kind: 'agent-role', statement: '习惯用 opencode 做编程', evidence: '依据', confidence: 'high', status: 'active' }] } : undefined,
  }
}

// 1) onboarding view
mod.apply(makeCtx(() => overview(false)))
let root = createRoot(document.getElementById('root'))
await act(async () => { root.render(React.createElement(Panel)) })
await new Promise((r) => setTimeout(r, 80))
let text = document.getElementById('root').textContent
assert.ok(text.includes('大总管'), 'title rendered')
assert.ok(text.includes('欢迎使用大总管'), 'onboarding rendered')
assert.ok(text.includes('行为分析看多久'), 'onboarding question rendered')
console.log('render ok (onboarding):', text.slice(0, 70).replace(/\s+/g, ' '))

// 2) loaded view: default tab is config (settings + triggers); inbox is gone
await act(async () => { root.unmount() })
mod.apply(makeCtx(() => overview(true)))
root = createRoot(document.getElementById('root'))
await act(async () => { root.render(React.createElement(Panel)) })
await new Promise((r) => setTimeout(r, 80))
text = document.getElementById('root').textContent
assert.ok(text.includes('配置'), 'config tab rendered')
assert.ok(text.includes('巡检节律'), 'settings form rendered')
assert.ok(text.includes('跨设备同步'), 'sync card rendered')
assert.ok(text.includes('触发规则'), 'triggers rendered in config tab')
assert.ok(![...document.querySelectorAll('button')].some((b) => b.textContent.includes('收件箱')), 'inbox tab removed')
assert.ok(text.includes('立即巡检'), 'scan now button kept')
console.log('render ok (config):', text.slice(0, 90).replace(/\s+/g, ' '))

// 3) insight tab: work items + habits render, read-only (no status buttons)
const ledgerBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('行为洞察'))
assert.ok(ledgerBtn, 'insight tab button exists')
await act(async () => { ledgerBtn.click() })
await new Promise((r) => setTimeout(r, 40))
text = document.getElementById('root').textContent
assert.ok(text.includes('行为洞察'), 'insight tab rendered')
assert.ok(text.includes('测试工作项'), 'ledger item rendered')
assert.ok(text.includes('用户习惯'), 'habits rendered')
assert.ok(text.includes('习惯用 opencode 做编程'), 'habit statement rendered')
assert.ok(text.includes('可归档'), 'archive-ready badge rendered')
assert.ok(text.includes('洞察范围'), 'insight range selector rendered')
assert.ok(text.includes('等待中'), 'waiting column rendered')
assert.ok(text.includes('Agent 一览'), 'agent roster rendered')
assert.ok(text.includes('game-build'), 'subagent rendered')
assert.ok(text.includes('按规划执行开发'), 'subagent usedFor rendered')
console.log('render ok (insight):', text.slice(0, 90).replace(/\s+/g, ' '))

// 4) tasks tab: read-only list
const tasksBtn = [...document.querySelectorAll('button')].find((b) => b.textContent === '任务')
assert.ok(tasksBtn, 'tasks tab button exists')
await act(async () => { tasksBtn.click() })
await new Promise((r) => setTimeout(r, 40))
text = document.getElementById('root').textContent
assert.ok(text.includes('任务看板'), 'tasks tab rendered')
assert.ok(text.includes('测试任务'), 'task rendered')
assert.ok(text.includes('来自行为洞察'), 'insight task badge rendered')
assert.ok(text.includes('大总管派活'), 'dispatch task badge rendered')
assert.ok(text.includes('派活结果摘要'), 'dispatch task result rendered')
console.log('render ok (tasks):', text.slice(0, 90).replace(/\s+/g, ' '))

// 5) logs tab
const logsBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('运行日志'))
assert.ok(logsBtn, 'logs tab button exists')
await act(async () => { logsBtn.click() })
await new Promise((r) => setTimeout(r, 40))
text = document.getElementById('root').textContent
assert.ok(text.includes('运行状态'), 'logs tab rendered')
console.log('render ok (logs):', text.slice(0, 90).replace(/\s+/g, ' '))

await act(async () => { root.unmount() })
console.log('render smoke done')
process.exit(0)
