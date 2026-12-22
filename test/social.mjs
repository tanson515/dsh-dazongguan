import assert from 'node:assert/strict'
import { likeBilibili, postWeibo } from '../lib/social-actions.js'

let passed = 0
async function ok(name, fn) { try { await fn(); passed += 1; console.log('ok -', name) } catch (e) { console.error('FAIL -', name, '\n ', e.message); process.exitCode = 1 } }

const calls = []
const fakeFetch = async (url, opts = {}) => {
  calls.push({ url: String(url), opts })
  if (String(url).includes('/x/web-interface/view')) return { json: async () => ({ code: 0, data: { aid: 123456 } }) }
  if (String(url).includes('/x/web-interface/archive/like')) return { json: async () => ({ code: 0 }) }
  if (String(url).includes('/ajax/statuses/update')) return { json: async () => ({ ok: 1, data: { idstr: '42' } }) }
  return { json: async () => ({}) }
}

await ok('bilibili like resolves aid and posts csrf', async () => {
  calls.length = 0
  const r = await likeBilibili('https://www.bilibili.com/video/BV1xx411c7mD?p=1', 'SESSDATA=x; bili_jct=csrf123', fakeFetch)
  assert.equal(r.ok, true, r.error)
  assert.equal(calls.length, 2)
  const like = calls[1]
  assert.equal(like.opts.method, 'POST')
  assert.ok(String(like.opts.body).includes('aid=123456'))
  assert.ok(String(like.opts.body).includes('csrf=csrf123'))
  assert.equal(like.opts.headers.cookie, 'SESSDATA=x; bili_jct=csrf123')
})

await ok('bilibili like rejects missing cookie / bad url', async () => {
  assert.equal((await likeBilibili('https://www.bilibili.com/video/BV1xx411c7mD', '', fakeFetch)).ok, false)
  assert.equal((await likeBilibili('https://example.com/no-bv', 'a=1', fakeFetch)).ok, false)
})

await ok('weibo post sends xsrf header and content', async () => {
  calls.length = 0
  const r = await postWeibo('今天天气不错', 'SUB=1; XSRF-TOKEN=tok9', fakeFetch)
  assert.equal(r.ok, true, r.error)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].opts.headers['x-xsrf-token'], 'tok9')
  assert.ok(String(calls[0].opts.body).includes('content='))
})

await ok('weibo post rejects empty text / cookie', async () => {
  assert.equal((await postWeibo('', 'SUB=1', fakeFetch)).ok, false)
  assert.equal((await postWeibo('hi', '', fakeFetch)).ok, false)
})

console.log(`\n${passed} social checks passed`)
