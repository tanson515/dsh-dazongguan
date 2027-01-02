import './isolate-env.mjs'
// dzg-card 对话卡片：客户端围栏 HOC 解析/渲染/回退 + 首次了解报告原生卡片输出。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { buildLearningReport, PLAIN_GUIDE } from '../lib/plain.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok -', name) }
  catch (e) { console.error('FAIL -', name, '\n ', e?.stack || e); process.exitCode = 1 }
}

let loaded = null
globalThis.window = { __ModuleLoader__: { load(def) { loaded = def } } }
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
await import('../client.js')
const fakeReact = { createElement: (...args) => args, useState: (v) => [v, () => {}], useEffect: () => {}, useCallback: (fn) => fn, useRef: (v) => ({ current: v }) }
const mod = loaded.factory(() => fakeReact)
const registered = []
const hostCtx = { sessions: null, get: (name) => (name === 'sessions' ? hostCtx.sessions : undefined), slots: { inject: (_slot, cb) => cb(), register: (opts, comp) => { registered.push({ opts, comp }); return () => {} } } }
mod.apply(hostCtx)
const fence = registered.find((r) => r.opts.name === 'conversation.chat.markdown.fence')
const Card = fence?.comp
function findNodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    if (pred(node)) out.push(node)
    for (const x of node) findNodes(x, pred, out)
    return out
  }
  for (const v of Object.values(node)) findNodes(v, pred, out)
  return out
}
const findNode = (node, pred) => findNodes(node, pred)[0] || null

await ok('client registers dzg-card layer on conversation.chat.markdown.fence (id/order/key correct)', () => {
  assert.ok(fence, 'fence slot registration exists alongside panels')
  assert.equal(fence.opts.id, 'dazongguan/card')
  assert.equal(fence.opts.key, 'dzg-card')
  assert.equal(fence.opts.order, 0)
  assert.equal(typeof Card, 'function')
})

await ok('valid dzg-card JSON renders a styled card with title/meta/body/next/actions and no raw JSON fence', () => {
  const tree = Card({ sessionId: 'session-test', lang: 'dzg-card', streaming: false, code: JSON.stringify({ kind: 'decision', title: '3D 游戏画面音效与联机测试', meta: ['opencode', '已 19 天 3 小时'], body: '22 个新音效已接好，试听页已恢复。', next: '等你拍板', actions: ['A 满意就定稿提交', 'B 告诉我要换哪类音效'] }) })
  const s = JSON.stringify(tree)
  assert.ok(Array.isArray(tree) && tree[1].className === 'dzg-chat-card')
  assert.equal(tree[1]['data-kind'], 'decision')
  assert.ok(s.includes('⏳ 等你决定'))
  assert.ok(s.includes('3D 游戏画面音效与联机测试'))
  assert.ok(s.includes('opencode · 已 19 天 3 小时'))
  assert.ok(s.includes('22 个新音效已接好，试听页已恢复。'))
  assert.ok(s.includes('👉 等你拍板'))
  assert.ok(s.includes('A 满意就定稿提交') && s.includes('B 告诉我要换哪类音效'))
  const actionsNode = findNode(tree, (n) => n[0] === 'div' && n[1] && n[1].className === 'dzg-card-actions')
  assert.ok(actionsNode, 'actions render as a clickable button row')
  assert.ok(JSON.stringify(actionsNode).includes('点击直接发送：'), 'actions row says clicking sends directly')
  const actionButtons = findNodes(tree, (n) => n[0] === 'button')
  assert.equal(actionButtons.length, 2, 'each action renders as a real button')
  assert.equal(actionButtons[0][1].type, 'button')
  assert.equal(actionButtons[0][1].disabled, false)
  assert.ok(actionButtons[0][1].title.includes('点击直接发送'))
  assert.equal(actionButtons[0][1].style.cursor, 'pointer')
  assert.ok(actionButtons[0][1].style.background && actionButtons[0][1].style.borderRadius)
  assert.ok(actionButtons[0][2].includes('A 满意就定稿提交') && actionButtons[1][2].includes('B 告诉我要换哪类音效'))
})

await ok('invalid/incomplete JSON falls back to children (original code block), unknown kind becomes note, text sanitizes backticks', () => {
  const fallback = { type: 'pre', props: { children: 'raw dzg-card' } }
  assert.equal(Card({ code: '{bad json', streaming: true, children: fallback }), fallback, 'streaming incomplete JSON shows raw block')
  assert.equal(Card({ code: '{bad json', streaming: false, children: fallback }), fallback, 'final invalid JSON shows raw block')
  assert.equal(Card({ code: JSON.stringify({ kind: 'decision' }), children: fallback }), fallback, 'missing title/body is not a card')
  assert.equal(Card({ code: 'not json' }), null)
  const note = Card({ code: JSON.stringify({ kind: 'mystery', body: '只有正文' }), streaming: false })
  assert.equal(note[1]['data-kind'], 'note')
  const many = Card({ code: JSON.stringify({ kind: 'done', title: 'T```x', actions: ['1', '2', '3', '4', '5', '6'] }) })
  const s = JSON.stringify(many)
  assert.ok(s.includes('｀｀｀'), 'backticks in card text are sanitized')
  const manyButtons = findNodes(many, (n) => n[0] === 'button')
  assert.equal(manyButtons.length, 4, 'actions capped at 4')
  assert.ok(manyButtons.every((b) => b[1].disabled === true), 'buttons without a sessionId are disabled')
  assert.ok(manyButtons.some((b) => b[2] === '1') && manyButtons.some((b) => b[2] === '4') && !manyButtons.some((b) => b[2] === '5' || b[2] === '6'))
})

await ok('clicking an action button sends the exact option text through the bound session conversation.send', async () => {
  const sent = []
  hostCtx.sessions = {
    binding(sessionId) {
      assert.equal(sessionId, 'session-click')
      return { ctx: { get: (name) => (name === 'conversation' ? { async send(text) { sent.push({ sessionId, text }) } } : undefined) } }
    },
  }
  try {
    const tree = Card({ sessionId: 'session-click', lang: 'dzg-card', streaming: false, code: JSON.stringify({ kind: 'decision', title: '等待确认', body: '请选一项', actions: ['试过了，能正常用', '新聊天有问题'] }) })
    const buttons = findNodes(tree, (n) => n[0] === 'button')
    assert.equal(buttons.length, 2)
    assert.equal(buttons[0][1].disabled, false)
    buttons[0][1].onClick()
    await new Promise((r) => setTimeout(r, 5))
    assert.deepEqual(sent, [{ sessionId: 'session-click', text: '试过了，能正常用' }], 'sends the clicked option verbatim to the card session')
  } finally { hostCtx.sessions = null }
})

await ok('missing session/conversation or rejected conversation.send is handled without throwing (retryable error path)', async () => {
  const treeNoSession = Card({ lang: 'dzg-card', streaming: false, code: JSON.stringify({ kind: 'decision', title: '无会话', actions: ['A'] }) })
  const noSessionButtons = findNodes(treeNoSession, (n) => n[0] === 'button')
  assert.equal(noSessionButtons[0][1].disabled, true, 'button disabled when sessionId is missing')
  hostCtx.sessions = { binding: () => ({ ctx: { get: () => ({ async send() { throw new Error('conversation.send failed: session/forbidden: denied') } }) } }) }
  try {
    const tree = Card({ sessionId: 'session-err', lang: 'dzg-card', streaming: false, code: JSON.stringify({ kind: 'decision', title: '发送失败', actions: ['重试选项'] }) })
    const button = findNodes(tree, (n) => n[0] === 'button')[0]
    assert.equal(button[1].disabled, false)
    button[1].onClick()
    await new Promise((r) => setTimeout(r, 5))
  } finally { hostCtx.sessions = null }
})

await ok('buildLearningReport emits valid dzg-card JSON fences for items, bullet lists for habits/agents, and no table syntax', () => {
  const report = buildLearningReport({
    ledger: { sessionCount: 12, days: 7, items: [{ title: '报价机器人排查', summary: '已查清原因', status: 'continue', nextSteps: ['继续观察'], recentAt: 2 }, { title: '等你确认的设计', summary: '已出两版', status: 'waiting', nextSteps: ['选一版'], recentAt: 1 }], roster: { agents: [{ id: 'dsh', label: 'DSH', usedFor: '查资料与维护插件' }] } },
    habits: { habits: [{ statement: '汇报先说结论', status: 'active' }, { statement: '旧习惯', status: 'retired' }] }, days: 7,
  })
  const blocks = [...report.matchAll(/```dzg-card\n([\s\S]*?)\n```/g)].map((m) => JSON.parse(m[1]))
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].title, '报价机器人排查'); assert.equal(blocks[0].kind, 'doing'); assert.ok(blocks[0].next.includes('继续观察'))
  assert.equal(blocks[1].kind, 'decision'); assert.ok(blocks[1].meta.includes('等你决定'))
  assert.ok(report.includes('- 汇报先说结论') && report.includes('- **DSH**：查资料与维护插件'))
  assert.ok(!report.includes('| 事项 |') && !report.includes('旧习惯'))
  assert.ok(report.includes('我已经完成「了解你」'))
})

await ok('REPORT_GUIDE_BODY / owner guidance instruct dzg-card + list with plain-text fallback and no default table header', () => {
  const src = fs.readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8')
  assert.ok(src.includes('```dzg-card') && src.includes('"kind":"decision"') && src.includes('清单卡片版式'))
  assert.ok(src.includes('不要默认输出大段 Markdown 表格') && src.includes('输出不了合法 dzg-card 时') && src.includes('绝不能退回大表格'))
  assert.ok(src.includes('会渲染为可点击按钮、点击后直接把该短句发送到当前会话'), 'report guide says actions are clickable send buttons')
  assert.ok(PLAIN_GUIDE.includes('卡片里的 actions/选项是可点击按钮，点击后会直接把该短句发送到当前会话'), 'plain guide says actions are clickable send buttons')
  assert.ok(!src.includes('| 任务 | 负责 | 现状 | 要你定 | 时间节点 | 变化 |'), 'old default big-table template removed from prompts')
})

console.log(`\n${passed} cards checks passed`)
