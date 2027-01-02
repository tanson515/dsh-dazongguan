import './isolate-env.mjs'
// dzg-card 对话卡片：客户端围栏 HOC 解析/渲染/回退 + 卡片按钮直接改任务状态 + 首次了解报告原生卡片输出。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildLearningReport, PLAIN_GUIDE } from '../lib/plain.js'
import { normalizeCardTaskAction, buildCardTaskActionPatch } from '../lib/card-actions.js'
import { createStore } from '../lib/store.js'
import { applyCardTaskAction } from '../index.js'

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
const hostCtx = { connection: null, get: (name) => (name === 'connection' ? hostCtx.connection : undefined), slots: { inject: (_slot, cb) => cb(), register: (opts, comp) => { registered.push({ opts, comp }); return () => {} } } }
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
const decisionCard = (over = {}) => JSON.stringify({
  kind: 'decision', taskId: 'task-click', title: '等待确认', body: '请选一项',
  actions: [
    { label: '试过了，能正常用', status: 'done', resultSummary: '新聊天验证正常' },
    { label: '新聊天有问题', status: 'doing', nextStep: '排查新聊天问题' },
  ],
  ...over,
})

await ok('client registers dzg-card layer on conversation.chat.markdown.fence (id/order/key correct)', () => {
  assert.ok(fence, 'fence slot registration exists alongside panels')
  assert.equal(fence.opts.id, 'dazongguan/card')
  assert.equal(fence.opts.key, 'dzg-card')
  assert.equal(fence.opts.order, 0)
  assert.equal(typeof Card, 'function')
  assert.deepEqual(mod.inject, ['slots'], 'client does not need conversation/sessions just to update a task')
})

await ok('valid dzg-card JSON renders structured actions as clickable task-state buttons, without raw JSON fence', () => {
  const tree = Card({ lang: 'dzg-card', streaming: false, code: decisionCard({ title: '3D 游戏画面音效与联机测试', meta: ['opencode', '已 19 天 3 小时'], body: '22 个新音效已接好，试听页已恢复。', next: '等你拍板' }) })
  const s = JSON.stringify(tree)
  assert.ok(Array.isArray(tree) && tree[1].className === 'dzg-chat-card')
  assert.equal(tree[1]['data-kind'], 'decision')
  assert.ok(s.includes('⏳ 等你决定'))
  assert.ok(s.includes('3D 游戏画面音效与联机测试'))
  assert.ok(s.includes('opencode · 已 19 天 3 小时'))
  assert.ok(s.includes('22 个新音效已接好，试听页已恢复。'))
  assert.ok(s.includes('👉 等你拍板'))
  const actionsNode = findNode(tree, (n) => n[0] === 'div' && n[1] && n[1].className === 'dzg-card-actions')
  assert.ok(actionsNode, 'actions render as a button row')
  assert.ok(JSON.stringify(actionsNode).includes('点击直接改任务状态：'), 'actions row says clicking directly updates task state')
  assert.ok(!JSON.stringify(actionsNode).includes('发送给大总管'), 'card actions no longer send chat messages')
  const actionButtons = findNodes(tree, (n) => n[0] === 'button')
  assert.equal(actionButtons.length, 2, 'each structured action renders as a real button')
  assert.equal(actionButtons[0][1].type, 'button')
  assert.equal(actionButtons[0][1].disabled, false)
  assert.ok(actionButtons[0][1].title.includes('点击直接更新任务状态'))
  assert.ok(actionButtons[0][1].title.includes('不发消息'))
  assert.equal(actionButtons[0][1].style.cursor, 'pointer')
  assert.ok(actionButtons[0][1].style.background && actionButtons[0][1].style.borderRadius)
  assert.ok(actionButtons[0][2].includes('试过了，能正常用') && actionButtons[1][2].includes('新聊天有问题'))
})

await ok('invalid/incomplete JSON falls back; legacy string actions are plain text; structured actions cap at 4; missing taskId disables buttons', () => {
  const fallback = { type: 'pre', props: { children: 'raw dzg-card' } }
  assert.equal(Card({ code: '{bad json', streaming: true, children: fallback }), fallback, 'streaming incomplete JSON shows raw block')
  assert.equal(Card({ code: '{bad json', streaming: false, children: fallback }), fallback, 'final invalid JSON shows raw block')
  assert.equal(Card({ code: JSON.stringify({ kind: 'decision' }), children: fallback }), fallback, 'missing title/body is not a card')
  assert.equal(Card({ code: 'not json' }), null)
  const note = Card({ code: JSON.stringify({ kind: 'mystery', body: '只有正文' }), streaming: false })
  assert.equal(note[1]['data-kind'], 'note')
  // Old cards from previous versions have string actions without taskId/status: never render clickable buttons.
  const legacy = Card({ code: JSON.stringify({ kind: 'decision', title: '旧格式卡片', actions: ['旧选项A', '旧选项B'] }), streaming: false })
  assert.equal(findNodes(legacy, (n) => n[0] === 'button').length, 0, 'legacy string actions are not buttons')
  assert.ok(JSON.stringify(legacy).includes('建议回复：') && JSON.stringify(legacy).includes('“旧选项A”'))
  const many = Card({ code: JSON.stringify({ kind: 'done', taskId: 'task-many', title: 'T```x', actions: ['1', '2', '3', '4', '5', '6'].map((label) => ({ label, status: 'done' })) }) })
  const s = JSON.stringify(many)
  assert.ok(s.includes('｀｀｀'), 'backticks in card text are sanitized')
  const manyButtons = findNodes(many, (n) => n[0] === 'button')
  assert.equal(manyButtons.length, 4, 'structured actions capped at 4')
  assert.ok(manyButtons.every((b) => b[1].disabled === false))
  assert.ok(manyButtons.some((b) => b[2] === '1') && manyButtons.some((b) => b[2] === '4') && !manyButtons.some((b) => b[2] === '5' || b[2] === '6'))
  const noTask = Card({ code: decisionCard({ taskId: '' }), streaming: false })
  const disabledButtons = findNodes(noTask, (n) => n[0] === 'button')
  assert.equal(disabledButtons.length, 2)
  assert.ok(disabledButtons.every((b) => b[1].disabled === true), 'buttons without taskId are disabled')
  assert.ok(disabledButtons[0][1].title.includes('缺少任务 id'))
})

await ok('clicking a structured action button calls tasks.cardAction with taskId/status and sends no chat message', async () => {
  const calls = []
  hostCtx.connection = {
    rpc: {
      async call(path, api, payload) {
        calls.push({ path, api, payload })
        return { ok: true, value: { taskId: payload.taskId, title: '等待确认', status: payload.status, label: payload.label } }
      },
    },
  }
  try {
    const tree = Card({ lang: 'dzg-card', streaming: false, code: decisionCard() })
    const buttons = findNodes(tree, (n) => n[0] === 'button')
    assert.equal(buttons.length, 2)
    assert.equal(buttons[0][1].disabled, false)
    buttons[0][1].onClick()
    await new Promise((r) => setTimeout(r, 5))
    assert.deepEqual(calls, [{
      path: '/api', api: 'dazongguan',
      payload: { endpoint: 'tasks.cardAction', taskId: 'task-click', label: '试过了，能正常用', status: 'done', nextStep: '', resultSummary: '新聊天验证正常' },
    }], 'click updates the task through the plugin RPC only')
    const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.ok(src.includes("endpoint: 'tasks.cardAction'"))
    assert.ok(!src.includes('conversation.send') && !src.includes("get('conversation')"), 'client no longer sends replies via conversation')
  } finally { hostCtx.connection = null }
})

await ok('rejected task RPC and missing host connection are handled without throwing; buttons stay retryable', async () => {
  hostCtx.connection = { rpc: { async call() { return { ok: false, error: { message: '任务已归档，不能再改状态' } } } } }
  try {
    const tree = Card({ lang: 'dzg-card', streaming: false, code: decisionCard() })
    const button = findNodes(tree, (n) => n[0] === 'button')[0]
    assert.equal(button[1].disabled, false)
    button[1].onClick()
    await new Promise((r) => setTimeout(r, 5))
    const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.ok(src.includes("role: 'alert'") && src.includes("T('更新失败：', 'Update failed: ')"))
  } finally { hostCtx.connection = null }
  const treeNoConn = Card({ lang: 'dzg-card', streaming: false, code: decisionCard() })
  const noConnButton = findNodes(treeNoConn, (n) => n[0] === 'button')[0]
  noConnButton[1].onClick()
  await new Promise((r) => setTimeout(r, 5))
})

await ok('card task action validation and patch builder: whitelist status, clear review/conflict, honor done and pinned nextStep', () => {
  const now = 1798880000000
  assert.equal(normalizeCardTaskAction({}).ok, false)
  assert.equal(normalizeCardTaskAction({ taskId: 'task-1', status: 'done' }).ok, false, 'label required')
  assert.equal(normalizeCardTaskAction({ taskId: 'task-1', label: '完成', status: 'bogus' }).ok, false, 'status whitelist')
  assert.equal(normalizeCardTaskAction({ label: '完成', status: 'done' }).ok, false, 'taskId required')
  const norm = normalizeCardTaskAction({ taskId: '  task-1  ', label: ' 验收通过 ', status: 'done', nextStep: '', resultSummary: ' 可用 ', extra: 'ignored' })
  assert.deepEqual(norm, { ok: true, value: { taskId: 'task-1', label: '验收通过', status: 'done', nextStep: '', resultSummary: '可用' } })
  const base = { id: 'task-1', status: 'review', nextStep: '等老板验收', resultSummary: '已交付', pinnedFields: [] }
  const donePatch = buildCardTaskActionPatch(base, norm.value, now)
  assert.equal(donePatch.status, 'done'); assert.equal(donePatch.nextStep, ''); assert.equal(donePatch.resultSummary, '可用')
  assert.equal(donePatch.statusChangedAt, now); assert.equal(donePatch.reviewClearedAt, now); assert.equal(donePatch.reviewNeeded, false); assert.equal(donePatch.syncConflict, '')
  assert.ok(!('archived' in donePatch) && !('dispatch' in donePatch), 'patch only changes task board fields')
  const pinned = buildCardTaskActionPatch({ ...base, pinnedFields: ['nextStep'] }, { ...norm.value, resultSummary: '' }, now)
  assert.ok(!('nextStep' in pinned), 'pinned nextStep preserved when done action omits nextStep')
  assert.ok(!('resultSummary' in pinned), 'existing result summary preserved when not provided')
  const doing = { taskId: 'task-1', label: '继续调整', status: 'doing', nextStep: '按老板反馈调整简历', resultSummary: '' }
  const doingPatch = buildCardTaskActionPatch(base, doing, now)
  assert.equal(doingPatch.status, 'doing'); assert.equal(doingPatch.nextStep, '按老板反馈调整简历'); assert.ok(!('resultSummary' in doingPatch), 'non-done action keeps existing summary by omission')
  const noNext = buildCardTaskActionPatch(base, { ...doing, nextStep: '' }, now)
  assert.ok(!('nextStep' in noNext), 'non-done action without nextStep keeps existing nextStep')
  const doneFallback = buildCardTaskActionPatch({ ...base, resultSummary: '' }, norm.value, now)
  assert.equal(doneFallback.resultSummary, '可用')
  const same = buildCardTaskActionPatch({ ...base, status: 'done' }, norm.value, now)
  assert.ok(!('statusChangedAt' in same), 'same status does not rewrite statusChangedAt')
})

await ok('applyCardTaskAction updates the task store directly (done/doing, clears pending/review, audits, rejects invalid/archived)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-card-action-'))
  try {
    const store = createStore(dir)
    const now = 1798881000000
    store.saveTasks([
      { id: 'task-card-1', title: 'Hermes 迁移验收', status: 'review', nextStep: '等老板验收', resultSummary: '已搬完', pendingOwnerSig: 'sig-old', pendingOwnerAt: now - 1000, pendingOwnerText: '旧消息', reviewNeeded: true, reviewNote: '疑点', reviewFlaggedAt: now - 500, syncConflict: { fields: ['status'] }, updatedAt: now - 2000 },
      { id: 'task-card-2', title: '简历调整', status: 'waiting', nextStep: '原下一步', resultSummary: '已有摘要', pinnedFields: ['nextStep'], updatedAt: now - 2000 },
      { id: 'task-card-3', title: '人工重开测试', status: 'done', archivedSessionClosedAt: now - 5000, archivedSessionClosedReason: 'linked_sessions_archived', archivedSessionClosedFromStatus: 'waiting', sessionKeys: ['dsh:session-old'], resultSummary: '关联会话已归档，系统自动标记完成', updatedAt: now - 2000 },
    ])
    const res = applyCardTaskAction(store, { taskId: 'task-card-1', label: '验收通过，没问题', status: 'done', resultSummary: '新聊天验证正常', archived: true, extra: 'ignored' }, now)
    assert.equal(res.ok, true); assert.equal(res.taskId, 'task-card-1'); assert.equal(res.status, 'done'); assert.equal(res.label, '验收通过，没问题')
    const t1 = store.loadTasks().find((t) => t.id === 'task-card-1')
    assert.equal(t1.status, 'done'); assert.equal(t1.nextStep, ''); assert.equal(t1.resultSummary, '新聊天验证正常'); assert.equal(t1.statusChangedAt, now); assert.equal(t1.reviewNeeded, false); assert.equal(t1.reviewNote, ''); assert.equal(t1.syncConflict, '')
    for (const k of ['pendingOwnerSig', 'pendingOwnerText', 'pendingOwnerAt']) assert.ok(!(k in t1), k + ' cleared on card update')
    assert.ok(!('archived' in t1), 'client cannot archive via card action')
    const audit = store.loadAudit(10).find((a) => a.type === 'task_card_action')
    assert.ok(audit); assert.equal(audit.taskId, 'task-card-1'); assert.equal(audit.label, '验收通过，没问题'); assert.equal(audit.fromStatus, 'review'); assert.equal(audit.toStatus, 'done'); assert.equal(audit.via, 'card')
    const res2 = applyCardTaskAction(store, { taskId: 'task-card-2', label: '有问题，需要调整', status: 'doing', nextStep: '按老板反馈继续调整' }, now + 1)
    assert.equal(res2.status, 'doing')
    const t2 = store.loadTasks().find((t) => t.id === 'task-card-2')
    assert.equal(t2.status, 'doing'); assert.equal(t2.nextStep, '按老板反馈继续调整'); assert.equal(t2.resultSummary, '已有摘要')
    const res3 = applyCardTaskAction(store, { taskId: 'task-card-3', label: '还需要继续处理', status: 'doing', nextStep: '继续修复' }, now + 2)
    assert.equal(res3.status, 'doing')
    const t3 = store.loadTasks().find((t) => t.id === 'task-card-3')
    assert.equal(t3.status, 'doing'); assert.equal(t3.archivedSessionManualOverrideAt, now + 2); assert.deepEqual(t3.archivedSessionOverrideKeys, ['dsh:session-old']); assert.equal(t3.archivedSessionPendingConfirm, false); assert.equal(t3.resultSummary, '')
    assert.throws(() => applyCardTaskAction(store, { taskId: 'missing', label: 'x', status: 'done' }, now), /没有找到这个任务/)
    assert.throws(() => applyCardTaskAction(store, { taskId: 'task-card-1', label: 'x', status: 'not-a-status' }, now), /状态不合法/)
    store.saveTasks(store.loadTasks().map((t) => t.id === 'task-card-1' ? { ...t, archived: true } : t))
    assert.throws(() => applyCardTaskAction(store, { taskId: 'task-card-1', label: 'x', status: 'doing' }, now), /已归档/)
  } finally {
    if (dir.startsWith(os.tmpdir()) && path.basename(dir).startsWith('dazongguan-card-action-')) fs.rmSync(dir, { recursive: true, force: true })
  }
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

await ok('REPORT_GUIDE_BODY / owner guidance instruct structured task-state card buttons with real taskId and no message sending', () => {
  const src = fs.readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8')
  assert.ok(src.includes('```dzg-card') && src.includes('"kind":"decision"') && src.includes('清单卡片版式'))
  assert.ok(src.includes('不要默认输出大段 Markdown 表格') && src.includes('输出不了合法 dzg-card 时') && src.includes('绝不能退回大表格'))
  assert.ok(src.includes('"taskId":"task-xxx"') && src.includes('"status":"done"') && src.includes('"status":"doing"'), 'template carries taskId and structured action statuses')
  assert.ok(src.includes('点击按钮会直接更新 taskId 对应任务的状态/下一步/结果摘要，不发消息、不调用模型'), 'report guide describes direct state updates without LLM')
  assert.ok(src.includes('凡是带 actions 的卡片必须填任务快照里的真实 taskId，不能编造'), 'report guide forbids fabricated task ids')
  assert.ok(PLAIN_GUIDE.includes('卡片里的 actions/按钮会直接更新对应任务状态（卡片须带真实 taskId 和结构化状态动作），不发消息、不耗 token'), 'plain guide describes zero-token task updates')
  assert.ok(!src.includes('可直接回复的选项与后果') && !src.includes('点击后直接把该短句发送到当前会话'), 'old send-message prompt removed')
  assert.ok(!src.includes('| 任务 | 负责 | 现状 | 要你定 | 时间节点 | 变化 |'), 'old default big-table template removed from prompts')
})

console.log(`\n${passed} cards checks passed`)
