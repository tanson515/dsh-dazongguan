#!/usr/bin/env node
// Minimal self-hosted sync endpoint for 大总管 (dsh-dazongguan).
// Usage:
//   $env:DAZONGGUAN_SYNC_USERS = '{"alice":"secret-token-a","bob":"secret-token-b"}'
//   $env:DAZONGGUAN_SYNC_DATA  = 'D:\dazongguan-sync'
//   node scripts/sync-server.mjs            # listens on 127.0.0.1:8787 by default
// Env: DAZONGGUAN_SYNC_PORT (default 8787), DAZONGGUAN_SYNC_HOST (default 127.0.0.1)
// Routes (Authorization: Bearer <token>, x-dazongguan-user: <name>):
//   GET  /pull  -> { version, at, user, triggers, tasks, profile }
//   POST /push  <- same shape (stored as-is)
//   GET  /health
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'

const PORT = Number(process.env.DAZONGGUAN_SYNC_PORT || 8787)
const HOST = process.env.DAZONGGUAN_SYNC_HOST || '127.0.0.1'
const DATA = process.env.DAZONGGUAN_SYNC_DATA || path.join(process.cwd(), 'dazongguan-sync-data')
let USERS = {}
try { USERS = JSON.parse(process.env.DAZONGGUAN_SYNC_USERS || '{}') } catch { USERS = {} }
if (!Object.keys(USERS).length) {
  console.error('DAZONGGUAN_SYNC_USERS is empty. Example: {"alice":"token-a","bob":"token-b"}')
  process.exit(1)
}
fs.mkdirSync(DATA, { recursive: true })

function userFile(user) { return path.join(DATA, `${user.replace(/[^a-zA-Z0-9_.-]/g, '_')}.json`) }
function readUser(user) { try { return JSON.parse(fs.readFileSync(userFile(user), 'utf8')) } catch { return { version: 1, at: 0, user, triggers: [], tasks: [], profile: {} } } }
function writeUser(user, data) { const tmp = userFile(user) + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(data), 'utf8'); fs.renameSync(tmp, userFile(user)) }

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
  if (url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, users: Object.keys(USERS).length })); return }
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  const user = String(req.headers['x-dazongguan-user'] || '')
  if (!user || !USERS[user] || USERS[user] !== token) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'unauthorized' })); return }
  if (url.pathname === '/pull' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(readUser(user))); return
  }
  if (url.pathname === '/push' && req.method === 'POST') {
    // 必须按 Buffer 累积再解码：如果把每个 chunk 单独转字符串，中文多字节字符跨 chunk 会被替换成乱码
    const chunks = []
    let size = 0
    let tooBig = false
    req.on('data', (c) => {
      if (tooBig) return
      size += c.length
      if (size > 5 * 1024 * 1024) { tooBig = true; req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      if (tooBig) return
      try { const data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); data.user = user; data.at = Date.now(); writeUser(user, data); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })) }
      catch (e) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(e?.message || e) })) }
    })
    return
  }
  res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' }))
})
server.listen(PORT, HOST, () => console.log(`dazongguan sync server on http://${HOST}:${PORT} (data: ${DATA})`))
