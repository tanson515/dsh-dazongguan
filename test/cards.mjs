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
const fakeReact = { createElement: (...args) => args, useState: (v) => [v, () => {}], useEffect: () => {}, useCallback: (fn) => fn }
const mod = loaded.factory(() => fakeReact)
const registered = []
mod.apply({ get: () => undefined, slots: { inject: (_slot, cb) => cb(), register: (opts, comp) => { registered.push({ opts, comp }); return () => {} } } })
const fence = registered.find((r) => r.opts.name === 'conversation.chat.markdown.fence')
const Card = fence?.comp

await ok('client registers dzg-card layer on conversation.chat.markdown.fence (id/order/key correct)', () => {
  assert.ok(fence, 'fence slot registration exists alongside panels')
  assert.equal(fence.opts.id, 'dazongguan/card')
  assert.equal(fence.opts.key, 'dzg-card')
  assert.equal(fence.opts.order, 0)
  assert.equal(typeof Card, 'function')
})

await ok('valid dzg-card JSON renders a styled card with title/meta/body/next/actions and no raw JSON fence', () => {
  const tree = Card({ lang: 'dzg-card', streaming: false, code: JSON.stringify({ kind: 'decision', title: '3D 游戏画面音效与联机测试', meta: ['opencode', '已 19 天 3 小时'], body: '22 个新音效已接好，试听页已恢复。', next: '等你拍板', actions: ['A 满意就定稿提交', 'B 告诉我要换哪类音效'] }) })
  const s = JSON.stringify(tree)
  assert.ok(Array.isArray(tree) && tree[1].className === 'dzg-chat-card')
  assert.equal(tree[1]['data-kind'], 'decision')
  assert.ok(s.includes('⏳ 等你决定'))
  assert.ok(s.includes('3D 游戏画面音效与联机测试'))
  assert.ok(s.includes('opencode · 已 19 天 3 小时'))
  assert.ok(s.includes('22 个新音效已接好，试听页已恢复。'))
  assert.ok(s.includes('👉 等你拍板'))
  assert.ok(s.includes('A 满意就定稿提交') && s.includes('B 告诉我要换哪类音效'))
  const findNode = (n, pred) => {
    if (!n || typeof n !== 'object') return null
    if (Array.isArray(n)) { if (pred(n)) return n; for (const x of n) { const f = findNode(x, pred); if (f) return f } return null }
    for (const v of Object.values(n)) { const f = findNode(v, pred); if (f) return f }
    return null
  }
  const actionsNode = findNode(tree, (n) => n[0] === 'div' && n[1] && n[1].className === 'dzg-card-actions')
  assert.ok(actionsNode, 'actions render as a plain reply-suggestion row')
  const actionsText = String(actionsNode[2] || '')
  assert.ok(actionsText.startsWith('可直接回复：'), 'actions labelled as direct-reply text, not buttons')
  assert.ok(actionsText.includes('“A 满意就定稿提交”') && actionsText.includes('“B 告诉我要换哪类音效”'))
  const actionStyle = actionsNode[1].style || {}
  assert.equal(actionStyle.userSelect, 'text')
  assert.ok(!actionStyle.background && !actionStyle.border && !actionStyle.borderRadius && !actionStyle.cursor, 'actions must not carry capsule/button styling')
  assert.equal(findNode(tree, (n) => n[0] === 'button'), null, 'actions are not button elements')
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
  assert.ok(s.includes('“1”') && s.includes('“4”') && !s.includes('“5”') && !s.includes('“6”'), 'actions capped at 4')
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
  assert.ok(src.includes('actions 只是给老板直接回复的建议短句，不是可点击按钮'), 'report guide clarifies actions are not clickable buttons')
  assert.ok(PLAIN_GUIDE.includes('卡片里的 actions/选项只是建议回复文字（不是按钮、不能点击）'), 'plain guide clarifies suggested replies are not buttons')
  assert.ok(!src.includes('| 任务 | 负责 | 现状 | 要你定 | 时间节点 | 变化 |'), 'old default big-table template removed from prompts')
})

console.log(`\n${passed} cards checks passed`)
