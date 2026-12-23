// agent-mesh gateway 调用（本机 http://127.0.0.1:4317；token 在 D:\agent-mesh\agents.json）
// 供 dazongguan_dispatch 工具（index.js）与派活任务跟踪（engine.js）共用。
import fs from 'node:fs'

const AGENTS_FILE = process.env.AGENT_MESH_AGENTS || 'D:/agent-mesh/agents.json'

export function meshToken() {
  try { return JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8')).token || '' } catch { return process.env.AGENT_MESH_TOKEN || '' }
}

export function meshBase() {
  return (process.env.AGENT_MESH_URL || 'http://127.0.0.1:4317').replace(/\/$/, '')
}

export async function meshFetch(pathname, opts = {}) {
  const token = meshToken() || process.env.AGENT_MESH_TOKEN || ''
  const res = await fetch(meshBase() + pathname, {
    method: opts.method || 'GET',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(opts.timeoutMs || 20000),
  })
  const raw = await res.text()
  let data = null
  try { data = JSON.parse(raw) } catch { data = { raw: raw.slice(0, 400) } }
  if (!res.ok) throw new Error('mesh ' + res.status + ': ' + (data && data.error ? data.error : raw.slice(0, 200)))
  return data
}

// mesh 任务状态 → 大总管任务看板状态（todo / doing / waiting / done）
export function meshStatusToTaskStatus(s) {
  if (s === 'done') return 'done'
  if (s === 'error') return 'waiting'
  if (s === 'running') return 'doing'
  return 'todo'
}

export function meshResultText(t) {
  if (!t || t.result == null) return ''
  if (typeof t.result === 'string') return t.result
  if (typeof t.result.text === 'string') return t.result.text
  try { return JSON.stringify(t.result) } catch { return String(t.result) }
}
