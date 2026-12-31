import './isolate-env.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import {
  defaultExperienceSettings, sanitizeExperienceSettings, parseExperienceCards, buildInjectionBlock,
  buildSharedMemoryDraft, buildReviewPrompt, createExperienceService, termsOf, scoreExperienceCard, defaultExperienceState,
  detectDshPython, chooseSharedMemoryPython,
} from '../lib/experience.js'

let pass = 0
async function ok(name, fn) {
  try { await fn(); console.log('ok -', name); pass++ }
  catch (e) { console.error('FAIL -', name, '\n', e.stack || e); process.exitCode = 1 }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

await ok('DSH bundled Python discovery and python choice prefer existing explicit/bundled paths', () => {
  const fakeRoot = path.join(os.tmpdir(), 'dazongguan-python-test')
  const expected = path.join(fakeRoot, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'python', 'python.exe')
  assert.equal(detectDshPython({ execPath: path.join(fakeRoot, 'DeepSeek Harness.exe'), resourcesPath: '', platform: 'win32', exists: (p) => p === expected }), expected)
  assert.equal(detectDshPython({ execPath: 'C:/x/node.exe', resourcesPath: '', platform: 'win32', exists: () => false }), '')
  assert.equal(chooseSharedMemoryPython({ envPython: '', profilePython: '', dshPython: 'C:/dsh/python.exe', platform: 'win32', exists: (p) => p === 'C:/dsh/python.exe' }), 'C:/dsh/python.exe')
  assert.equal(chooseSharedMemoryPython({ envPython: '', profilePython: 'C:/missing/python.exe', dshPython: 'C:/dsh/python.exe', platform: 'win32', exists: (p) => p === 'C:/dsh/python.exe' }), 'C:/dsh/python.exe')
  assert.equal(chooseSharedMemoryPython({ envPython: '', profilePython: 'python', dshPython: 'C:/dsh/python.exe', platform: 'win32', exists: (p) => p === 'C:/dsh/python.exe' }), 'C:/dsh/python.exe', 'DSH bundled Python is preferred over a bare profile command')
  assert.equal(chooseSharedMemoryPython({ envPython: 'custom-python', profilePython: '', dshPython: 'C:/dsh/python.exe', platform: 'win32', exists: (p) => p === 'C:/dsh/python.exe' }), 'custom-python', 'explicit env command still wins')
  assert.equal(chooseSharedMemoryPython({ envPython: '', profilePython: '', dshPython: '', platform: 'win32', exists: () => false }), 'python')
})

await ok('experience settings defaults and clamps', () => {
  const d = defaultExperienceSettings()
  assert.equal(d.enabled, true)
  assert.equal(d.writeTarget, 'local')
  assert.equal(d.maxCards, 5)
  assert.equal(d.maxInjectionChars, 2000)
  assert.equal(d.dailyReviewCalls, 1)
  const s = sanitizeExperienceSettings({ maxCards: 99, maxInjectionChars: 99999, perCardChars: 1, dailyReviewCalls: -2, dailyReviewCards: 0, reviewIntervalHours: 999, writeTarget: 'hack' })
  assert.equal(s.maxCards, 10)
  assert.equal(s.maxInjectionChars, 8000)
  assert.equal(s.perCardChars, 120)
  assert.equal(s.dailyReviewCalls, 0)
  assert.equal(s.dailyReviewCards, 1)
  assert.equal(s.reviewIntervalHours, 168)
  assert.equal(s.writeTarget, 'local')
  assert.equal(sanitizeExperienceSettings({ writeTarget: 'configured' }).writeTarget, 'configured')
  assert.equal(sanitizeExperienceSettings({ writeTarget: 'off' }).writeTarget, 'off')
})

await ok('parse experience cards rejects invalid and dedupes', () => {
  const json = JSON.stringify({ cards: [
    { taskId: 't1', type: 'pitfall', title: '派活先查原会话', cue: '同一个任务继续推进时', lesson: '先查原负责 agent 原会话，不要直接改派', evidence: '任务 t1 验收通过', confidence: 'high', tags: ['dispatch'] },
    { taskId: 't1', type: 'command', title: '同任务第二条', cue: '另一个场景', lesson: '同一任务最多一条，不应被接受', evidence: '证据', confidence: 'high' },
    { taskId: 'other', title: '不存在的任务', cue: 'x', lesson: 'y', confidence: 'low' },
    { taskId: 't1', title: '空', cue: '', lesson: '', confidence: 'low' },
  ] })
  const cards = parseExperienceCards(json, ['t1'])
  assert.equal(cards.length, 1)
  assert.equal(cards[0].confidence, 'high')
  assert.equal(cards[0].type, 'pitfall')
  assert.ok(cards[0].tags.includes('dazongguan-experience'))
  assert.ok(cards[0].tags.includes('work-method'))
  const twoTasks = parseExperienceCards(JSON.stringify({ cards: [
    { taskId: 'ta', type: 'decision', title: 'A', cue: '场景a', lesson: '方法a', confidence: 'medium' },
    { taskId: 'tb', type: 'bad-type', title: 'B', cue: '场景b', lesson: '方法b', confidence: 'high' },
    { taskId: 'ta', type: 'command', title: 'A2', cue: '场景a2', lesson: '方法a2', confidence: 'high' },
  ] }), ['ta', 'tb'])
  assert.equal(twoTasks.length, 2)
  assert.equal(twoTasks[0].type, 'decision')
  assert.equal(twoTasks[1].type, 'note', 'unknown type falls back to built-in note')
  assert.deepEqual(parseExperienceCards('not json', ['t1']), [])
})

await ok('experience injection block respects budgets and labels untrusted reference', () => {
  const cards = [
    { title: 'A', cue: '等老板决定时', lesson: '列出选项和影响，不替老板选', confidence: 'high', key: 'k1' },
    { title: 'B', cue: '任务卡住时', lesson: '先查原会话再决定是否续派', confidence: 'medium', key: 'k2' },
  ]
  const block = buildInjectionBlock(cards, { maxCards: 2, maxChars: 2000, perCardChars: 400 })
  assert.ok(block.includes('仅作方法参考'))
  assert.ok(block.includes('无需为同一批内容重复调用 kb_search') && block.includes('ref: k1'), 'prefetched experience tells the agent not to search the same batch again and keeps a reference id')
  assert.ok(block.includes('等老板决定时') && block.includes('先查原会话'))
  const one = buildInjectionBlock(cards, { maxCards: 1, maxChars: 2000, perCardChars: 400 })
  assert.ok(one.includes('A') && !one.includes('先查原会话'))
  const tiny = buildInjectionBlock(cards, { maxCards: 2, maxChars: 100, perCardChars: 400 })
  assert.ok(tiny.length < 200)
  const filtered = buildInjectionBlock([
    ...cards,
    { title: '低置信度不应注入', cue: '等老板决定时', lesson: '不要注入低置信度', confidence: 'low', status: 'active', key: 'k-low' },
    { title: '已退役不应注入', cue: '等老板决定时', lesson: '不要注入已退役', confidence: 'high', status: 'retired', key: 'k-retired' },
  ], { maxCards: 5, maxChars: 2000, perCardChars: 400 })
  assert.ok(!filtered.includes('低置信度不应注入') && !filtered.includes('已退役不应注入'))
  assert.equal(buildInjectionBlock([{ title: '仅低置信', cue: '场景', lesson: '方法', confidence: 'low' }]), '', 'all-low cards produce no injection header')
})

await ok('experience relevance scoring uses task terms and ignores generic terms', () => {
  const card = { title: '派活续接', cue: '原负责 agent 会话还在时', lesson: '先回原会话续接，不直接改派', tags: ['dispatch'], confidence: 'high' }
  const terms = termsOf('这个任务之前派给了原 agent，请回原会话续接并报告本轮进度')
  assert.ok(terms.size > 0)
  const s = scoreExperienceCard(card, terms)
  assert.ok(s >= 2, 'task-related terms score')
  assert.equal(scoreExperienceCard(card, new Set()), 0)
  assert.equal(scoreExperienceCard({ title: '无关经验', cue: '天气', lesson: '多喝水' }, termsOf('请检查服务器端口')), 0)
})

await ok('shared-memory draft has valid frontmatter and compact sections', () => {
  const { key, draft } = buildSharedMemoryDraft({
    title: '先查原会话', cue: '同一个任务继续推进时', lesson: '先查原负责 agent 原会话，不要直接改派',
    evidence: '任务 t1 验收通过', confidence: 'high', tags: ['dispatch', 'agent:opencode'],
  })
  assert.match(key, /^dazongguan\/lesson-[a-f0-9]{10}$/)
  assert.ok(draft.startsWith('---\n'))
  assert.ok(draft.includes('project: dazongguan'))
  assert.ok(draft.includes('type: note'))
  assert.ok(draft.includes('## 适用场景') && draft.includes('## 工作法') && draft.includes('## 证据') && draft.includes('## 置信度'))
})

await ok('review extracts cards, writes local shared-memory, records status and audit; no tasks skip', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-exp-test-'))
  try {
    const store = createStore(dir)
    store.saveSettings({ onboardingDone: true, onboardingStage: 'ready', channels: { sessionId: 'owner-x' }, experience: { enabled: true, read: true, autoWrite: true, writeTarget: 'local', dailyReviewCalls: 1, dailyReviewCards: 3, maxCards: 5, maxInjectionChars: 2000, perCardChars: 400, reviewIntervalHours: 24 } })
    const calls = []
    let llmCalls = 0
    const llm = { async complete() { llmCalls++; return { text: JSON.stringify({ cards: [{ taskId: 'task-done', title: '先查原会话', cue: '同一个任务继续推进时', lesson: '先查原负责 agent 原会话，不要直接改派', evidence: '任务 task-done 已完成', confidence: 'high', tags: ['dispatch'] }] }), tokens: 123 } } }
    const service = createExperienceService({ store, llm, dataDir: dir, runKbOverride: async (args) => {
      calls.push(args)
      if (args[0] === 'search') return JSON.stringify({ entries: [] })
      if (args[0] === 'upsert') return JSON.stringify({ id: 'exp-test-001', key: 'dazongguan/lesson-test' })
      return ''
    } })
    const none = await service.reviewNow({ force: true, manual: true })
    assert.equal(none.skipped, 'no-tasks')
    assert.equal(llmCalls, 0)
    const now = Date.now()
    store.upsertTask({ id: 'task-done', title: '把任务交接回原会话', status: 'done', agent: 'opencode', notes: '原计划已完成', updatedAt: now, source: 'insight' })
    const r = await service.reviewNow({ force: true, manual: true })
    assert.equal(r.ok, true)
    assert.equal(llmCalls, 1)
    assert.equal(r.cards.length, 1)
    assert.equal(r.cards[0].published, true)
    assert.ok(calls.some((a) => a[0] === 'upsert' && a.includes('--file')))
    const st = service.getStatus()
    assert.equal(st.state.totalReviews, 1)
    assert.equal(st.state.totalCards, 1)
    assert.equal(st.state.tokensToday, 123)
    assert.equal(st.recentCards.length, 1)
    assert.ok(store.loadAudit(20).some((x) => x.type === 'experience_reviewed' && x.cards === 1 && x.published === 1))
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* self-created temp */ }
  }
})

await ok('auto review respects disabled, interval and daily budget without calling llm', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-exp-test2-'))
  try {
    const store = createStore(dir)
    store.saveSettings({ onboardingDone: true, onboardingStage: 'ready', experience: { enabled: true, autoWrite: true, dailyReviewCalls: 0 } })
    store.upsertTask({ id: 't', title: 'x', status: 'done', updatedAt: Date.now() })
    let llmCalls = 0
    const llm = { async complete() { llmCalls++; return { text: '{"cards":[]}', tokens: 1 } } }
    const service = createExperienceService({ store, llm, dataDir: dir, runKbOverride: async () => '{"entries":[]}' })
    const r = await service.maybeAutoReview(Date.now())
    assert.equal(r.skipped, 'budget')
    assert.equal(llmCalls, 0)
    store.saveSettings({ experience: { enabled: false } })
    const r2 = await service.maybeAutoReview(Date.now())
    assert.equal(r2.skipped, 'disabled')
    assert.equal(llmCalls, 0)
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* self-created temp */ }
  }
})

await ok('unavailable shared-memory still reviews/saves/injects internal cards but skips external publish', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-exp-test3-'))
  try {
    const store = createStore(dir)
    store.saveSettings({ onboardingDone: true, onboardingStage: 'ready', experience: { enabled: true, read: true, autoWrite: true, writeTarget: 'local' } })
    store.upsertTask({ id: 't-unavail', title: '不可用测试任务', status: 'done', updatedAt: Date.now() })
    let llmCalls = 0
    const llm = { async complete() { llmCalls += 1; return { text: '{"cards":[{"taskId":"t-unavail","title":"内部复盘可用","cue":"同一个任务继续推进时","lesson":"原会话续接和验收后继续推进，不要把内部经验也停掉","evidence":"测试任务完成","confidence":"high"}]}', tokens: 1 } } }
    const service = createExperienceService({ store, llm, dataDir: dir, availability: () => ({ available: false, reason: 'shared-memory 未安装' }) })
    const auto = await service.maybeAutoReview(Date.now())
    assert.equal(auto.ok, true)
    assert.equal(llmCalls, 1, 'internal review must still run without shared-memory')
    assert.equal(auto.cards.length, 1)
    assert.equal(auto.cards[0].published, false)
    assert.equal(auto.cards[0].externalSkipped, true)
    assert.equal(auto.cards[0].publishError, '', 'unavailable external store is skipped cleanly, not recorded as write failure')
    const stAuto = service.getStatus()
    assert.equal(stAuto.recentCards.length, 1, 'internal card must be saved')
    assert.equal(stAuto.available.configured, false)
    assert.match(stAuto.available.unavailableReason, /shared-memory 未安装/)
    const r2 = await service.reviewNow({ force: true, manual: true })
    assert.equal(r2.skipped, 'no-tasks')
    assert.equal(llmCalls, 1)
    const inj = await service.injectionForText('请处理任务：同一个任务继续推进时先原会话续接和验收后继续推进')
    assert.ok(inj.includes('来自大总管内部经验卡') && !inj.includes('kb_search'), 'internal-only injection does not advertise unavailable shared tools')
    assert.ok(inj.includes('原会话续接和验收后继续推进'))
    const st = service.getStatus()
    assert.equal(st.available.configured, false)
    assert.match(st.available.unavailableReason, /shared-memory 未安装/)
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* self-created temp */ }
  }
})

await ok('auto review skips unchanged evidence hash after interval; changed result evidence triggers LLM again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-exp-test-ev-'))
  try {
    const store = createStore(dir)
    store.saveSettings({ onboardingDone: true, onboardingStage: 'ready', experience: { enabled: true, autoWrite: true, dailyReviewCalls: 5, reviewIntervalHours: 24, writeTarget: 'local' } })
    const t = Date.now()
    store.upsertTask({ id: 't-evidence', title: '证据去重测试', status: 'done', agent: 'dsh', resultSummary: '结果A', updatedAt: t, createdAt: t })
    let llmCalls = 0
    const llm = { async complete() { llmCalls += 1; return { text: '{"cards":[]}', tokens: 7 } } }
    const service = createExperienceService({ store, llm, dataDir: dir, runKbOverride: async () => '{"entries":[]}' })
    const r1 = await service.maybeAutoReview(t)
    assert.equal(r1.ok, true); assert.equal(llmCalls, 1)
    // 只有跟踪时间戳变了、证据没变：间隔已到也不重复调用 LLM
    store.upsertTask({ ...store.loadTasks().find((x) => x.id === 't-evidence'), updatedAt: t + 3600000 })
    const r2 = await service.maybeAutoReview(t + 25 * 3600000)
    assert.equal(r2.skipped, 'unchanged-evidence'); assert.equal(llmCalls, 1)
    assert.ok(store.loadAudit(60).some((a) => a.type === 'experience_review_skipped_unchanged'))
    // 结果证据变了：重新复盘
    store.upsertTask({ ...store.loadTasks().find((x) => x.id === 't-evidence'), updatedAt: t + 2 * 3600000, resultSummary: '结果B（有新的验收证据）' })
    const r3 = await service.maybeAutoReview(t + 50 * 3600000)
    assert.equal(llmCalls, 2); assert.notEqual(r3.skipped, 'unchanged-evidence')
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* self-created temp */ }
  }
})

console.log(`${pass} experience checks passed`)
