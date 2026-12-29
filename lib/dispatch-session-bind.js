// 显式新开会话（newSession:true）的会话 id 自动回写：
// agent-mesh 0.2.2 对 DSH headless 新会话的 result.sessionId 返回 null，但 DSH 会在 ~/.dsh/sessions 下
// 生成新会话日志；这里按 派活开始时间 + 目标 cwd + 首条用户消息 hash 精确定位该新会话，交给任务跟踪回写。
// 只读会话日志，不改 DSH 日志/配置。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { readDshLogText, parseDshSessionLog } from './dsh-session-log.js'

export function dispatchMessageHash(text) {
  return createHash('sha1').update(String(text ?? '').replace(/\r\n/g, '\n').trim()).digest('hex').slice(0, 24)
}

function normalizeDir(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

// 返回 { id, title, cwd, createdAt, updatedAt, file } 或 null。
export function findNewDshSession({ dshHome = '', since = 0, cwd = '', messageHash = '', excludeIds = [] } = {}) {
  const cutoff = Number(since) || 0
  if (!cutoff || !messageHash) return null
  const excluded = new Set((Array.isArray(excludeIds) ? excludeIds : []).map(String).filter(Boolean))
  const base = path.join(dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions')
  let wsList
  try { wsList = fs.readdirSync(base, { withFileTypes: true }) } catch { return null }
  const matches = []
  const from = cutoff - 15000
  const until = Date.now() + 60000
  for (const ws of wsList) {
    if (!ws.isDirectory()) continue
    const wsDir = path.join(base, ws.name)
    let dirs
    try { dirs = fs.readdirSync(wsDir, { withFileTypes: true }) } catch { continue }
    for (const d of dirs) {
      if (!d.isDirectory() || !d.name.startsWith('session-') || excluded.has(d.name)) continue
      const dir = path.join(wsDir, d.name)
      let names
      try { names = fs.readdirSync(dir) } catch { continue }
      const fn = names.find((n) => n.endsWith('.jsonl.zstd')) || names.find((n) => n.endsWith('.jsonl'))
      if (!fn) continue
      const fp = path.join(dir, fn)
      let st
      try { st = fs.statSync(fp) } catch { continue }
      if (st.mtimeMs < from || st.mtimeMs > until || st.size > 32 * 1024 * 1024) continue
      let parsed
      try { parsed = parseDshSessionLog(readDshLogText(fp)) } catch { continue }
      const meta = parsed.meta || {}
      const id = String(meta.id || d.name)
      if (excluded.has(id)) continue
      if (meta.createdAt && (meta.createdAt < from || meta.createdAt > until)) continue
      if (normalizeDir(meta.cwd) !== normalizeDir(cwd)) continue
      const firstUser = (parsed.messages || []).find((m) => m.role === 'user')
      if (!firstUser || dispatchMessageHash(firstUser.text) !== messageHash) continue
      matches.push({ id, title: meta.title || '', cwd: meta.cwd || '', createdAt: Number(meta.createdAt) || 0, updatedAt: Number(meta.lastEventAt) || 0, file: fp })
    }
  }
  matches.sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt)
  return matches[0] || null
}
