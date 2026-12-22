// Work-ledger: read sessions from every agent, LLM-summarize what each session
// is working on, merge sessions of the same job into one work item.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { readDshWorkSessions, groupSessions, groupKeyOf, computeLedger, extractJsonArray, parseJsonObjects, sessionFingerprint } from '../lib/ledger.js'

let passed = 0
async function ok(name, fn) { try { await fn(); passed += 1; console.log('ok -', name) } catch (e) { console.error('FAIL -', name, '\n ', e.message); process.exitCode = 1 } }

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-ledger-'))
const sd = path.join(root, 'ws1', 'session-test-1')
fs.mkdirSync(sd, { recursive: true })
const lines = [
  { type: 'session', id: 'session-test-1', cwd: 'D:\\proj', createdAt: 1000 },
  { type: 'session/title', data: { title: '测试会话' } },
  { type: 'user/message', data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: '系统注入' }] } },
  { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我修 bug' }] } },
  { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '修好了' }] } } },
]
fs.writeFileSync(path.join(sd, 'session.v4.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'))

await ok('readDshWorkSessions reads user text and last assistant reply, skips schedule-source messages', async () => {
  const got = readDshWorkSessions({ root, days: 3650 })
  assert.equal(got.length, 1)
  assert.equal(got[0].title, '测试会话')
  assert.equal(got[0].userCount, 1)
  assert.equal(got[0].userTexts[0], '帮我修 bug')
  assert.equal(got[0].lastAssistant, '修好了')
  assert.equal(got[0].key, 'dsh:session-test-1')
})

await ok('groupSessions collapses sessions by agent + cwd (one job, many sessions)', async () => {
  const sessions = [
    { key: 'a', agent: 'opencode', id: 'a', cwd: 'D:\\game', title: 't1', updatedAt: 3 },
    { key: 'b', agent: 'opencode', id: 'b', cwd: 'D:/game/', title: 't2', updatedAt: 2 },
    { key: 'c', agent: 'dsh', id: 'c', cwd: 'D:/game', title: 't3', updatedAt: 1 },
  ]
  const gs = groupSessions(sessions)
  assert.equal(gs.length, 2)
  assert.equal(gs.find((g) => g.agent === 'opencode').sessions.length, 2)
  assert.equal(groupKeyOf(sessions[0]), 'opencode::D:/game')
})

await ok('extractJsonArray handles fenced JSON', async () => {
  const v = extractJsonArray('```json\n[{"key":"a","doing":"x"}]\n```')
  assert.equal(v.length, 1)
  assert.equal(v[0].doing, 'x')
})

await ok('parseJsonObjects salvages truncated JSONL output', async () => {
  const text = '{"key":"a","doing":"x","result":"","state":"doing"}\n{"key":"b","doing":"y","resu'
  const v = parseJsonObjects(text)
  assert.equal(v.length, 1)
  assert.equal(v[0].key, 'a')
})

await ok('computeLedger summarizes new sessions, caches them, and merges groups into work items', async () => {
  const store = createStore(fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-ledger-store-')))
  const sessions = [
    { key: 'dsh:1', agent: 'dsh', id: '1', title: '游戏画面', cwd: 'D:/game', updatedAt: 100, createdAt: 1, userCount: 2, userTexts: ['把画面做好'], lastAssistant: '做完了', stateHint: '' },
    { key: 'opencode:2', agent: 'opencode', id: '2', title: '游戏画面继续', cwd: 'D:/game', updatedAt: 200, createdAt: 2, userCount: 1, userTexts: ['继续优化'], lastAssistant: '还在改', stateHint: '' },
    { key: 'hermes:3', agent: 'hermes', id: '3', title: '小说转剧集', cwd: 'D:/novel', updatedAt: 150, createdAt: 3, userCount: 1, userTexts: ['用 H3 做剧集'], lastAssistant: '完成第一集', stateHint: '' },
  ]
  const prompts = []
  const llm = {
    complete: async (prompt) => {
      prompts.push(prompt)
      if (prompt.includes('每行一个 JSON 对象，对应一个会话')) {
        const keys = [...prompt.matchAll(/【([^】]+)】/g)].map((m) => m[1])
        return { text: JSON.stringify(keys.map((k) => ({ key: k, doing: `在忙 ${k}`, result: '产出', state: 'doing' }))) }
      }
      if (prompt.includes('工作台账分析层')) {
        const gs = [...prompt.matchAll(/^\[([^\]]+)\] agent=/gm)].map((m) => m[1])
        return { text: JSON.stringify([
          { title: '游戏画面打磨', summary: '在做游戏画面', status: 'doing', suggestion: '继续', groups: gs.filter((k) => k.includes('game')) },
          { title: '小说转剧集', summary: '把小说转剧集', status: 'done', suggestion: '', groups: gs.filter((k) => k.includes('novel')) },
        ]) }
      }
      return { text: '[]' }
    },
  }
  const settings = { llm: { enabled: true }, analysisRange: '7d' }
  const ledger = await computeLedger({ llm, settings, prev: null, sessions, days: 7, now: 1000 })
  assert.equal(ledger.items.length, 2)
  const game = ledger.items.find((x) => x.title === '游戏画面打磨')
  assert.equal(game.sessionCount, 2)
  assert.deepEqual([...game.agents].sort(), ['dsh', 'opencode'])
  assert.equal(game.status, 'doing')
  assert.equal(Object.keys(ledger.sessions).length, 3)
  assert.equal(ledger.summarized, 3)

  // Second run with unchanged sessions must reuse the cache (no LLM summary call).
  const before = prompts.length
  const ledger2 = await computeLedger({ llm, settings, prev: ledger, sessions, days: 7, now: 2000 })
  assert.equal(ledger2.summarized, 0)
  const summaryCalls = prompts.slice(before).filter((p) => p.includes('每行一个 JSON 对象，对应一个会话')).length
  assert.equal(summaryCalls, 0)
  assert.equal(sessionFingerprint(sessions[0]).length, 12)
})

await ok('store persists the ledger', async () => {
  const store = createStore(fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-ledger-store-')))
  assert.equal(store.loadLedger().items.length, 0)
  store.saveLedger({ generatedAt: 5, items: [{ id: 'wi:1', title: 'x' }], sessions: {} })
  assert.equal(store.loadLedger().items[0].title, 'x')
})

fs.rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ledger checks passed`)
