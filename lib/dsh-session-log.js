// DSH 会话日志的统一只读解析：insight 全量扫描与旧大总管口头线索共用，避免两处各自适配格式。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

export function readDshLogText(filePath) {
  const buf = fs.readFileSync(filePath)
  return String(filePath).endsWith('.zstd') ? zlib.zstdDecompressSync(buf).toString('utf8') : buf.toString('utf8')
}

export function findDshSessionLogFile(sessionId, { dshHome = '' } = {}) {
  const sid = String(sessionId || '').trim()
  if (!sid) return ''
  const base = path.join(dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions')
  try {
    for (const ws of fs.readdirSync(base, { withFileTypes: true })) {
      if (!ws.isDirectory()) continue
      const dir = path.join(base, ws.name, sid)
      if (!fs.existsSync(dir)) continue
      const entries = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl.zstd') || n.endsWith('.jsonl'))
      const fn = entries.find((n) => n.endsWith('.jsonl.zstd')) || entries.find((n) => n.endsWith('.jsonl'))
      if (fn) return path.join(dir, fn)
    }
  } catch { /* missing/unreadable sessions root */ }
  return ''
}

// 只返回真实老板发言（source.kind 缺省或 user）和大总管的文字回复；系统注入/工具回执一律不算对话。
export function parseDshSessionLog(text) {
  // 真实活动口径：lastEventAt 取日志事件的 time，而不是文件 mtime（mtime 被触碰不代表有新消息）。
  const meta = { id: '', title: '', cwd: '', createdAt: 0, preset: '', depth: 0, lastEventAt: 0, eventCount: 0, assistantCount: 0, userCount: 0, lastTurnEndAt: 0, lastTurnEndKind: '', lastUserAt: 0, lastAssistantAt: 0, lastUserText: '', lastAssistantText: '', outcome: '' }
  const messages = []
  let lastTurnStartAt = 0
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line) continue
    let o
    try { o = JSON.parse(line) } catch { continue }
    if (!o || typeof o !== 'object') continue
    meta.eventCount += 1
    const evTime = Number(o.time ?? o.timestamp ?? o.at)
    if (Number.isFinite(evTime) && evTime > 0 && evTime > meta.lastEventAt) meta.lastEventAt = evTime
    if (o?.type === 'session') {
      meta.id = o.id || meta.id
      meta.cwd = o.cwd || meta.cwd
      meta.createdAt = Number(o.createdAt) || meta.createdAt
      meta.preset = o.agentPreset || meta.preset
      meta.depth = Number(o.delegationDepth) || meta.depth
    } else if (o?.type === 'turn/start') {
      if (Number.isFinite(evTime) && evTime > lastTurnStartAt) lastTurnStartAt = evTime
    } else if (o?.type === 'turn/end') {
      const kind = String(o.data?.reason?.kind || '')
      meta.lastTurnEndAt = Number.isFinite(evTime) && evTime > 0 ? evTime : meta.lastTurnEndAt
      meta.lastTurnEndKind = kind
      meta.outcome = kind === 'completed' ? 'done' : kind === 'error' ? 'failed' : kind
    } else if (o?.type === 'session/title') {
      if (o.data?.title) meta.title = String(o.data.title)
    } else if (o?.type === 'user/message') {
      const kind = o.data?.source?.kind
      if (kind && kind !== 'user') continue
      const parts = Array.isArray(o.data?.content) ? o.data.content : (Array.isArray(o.data?.message?.content) ? o.data.message.content : [])
      const t = parts.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n').trim()
      if (t) {
        messages.push({ role: 'user', text: t }); meta.userCount += 1
        meta.lastUserText = t
        if (Number.isFinite(evTime) && evTime > 0) meta.lastUserAt = evTime
        if (Number.isFinite(evTime) && evTime > lastTurnStartAt) lastTurnStartAt = evTime
      }
    } else if (o?.type === 'assistant/message') {
      const parts = Array.isArray(o.data?.message?.content) ? o.data.message.content : (Array.isArray(o.data?.content) ? o.data.content : [])
      const t = parts.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n').trim()
      if (t) {
        messages.push({ role: 'assistant', text: t }); meta.assistantCount += 1
        meta.lastAssistantText = t
        if (Number.isFinite(evTime) && evTime > 0) meta.lastAssistantAt = evTime
      }
    }
  }
  // 失败/完成之后老板又发了新消息或新轮已开始、但还没 turn/end：真实状态是“进行中”，不能继续挂着上一轮的 failed/done。
  if (meta.lastTurnEndAt && lastTurnStartAt > meta.lastTurnEndAt) meta.outcome = ''
  return { meta, messages }
}
