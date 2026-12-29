// agent-mesh gateway 调用（本机 http://127.0.0.1:4317；token 在 D:\agent-mesh\agents.json）
// 供 dazongguan_dispatch 工具（index.js）与派活任务跟踪（engine.js）共用。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// agent-mesh 0.2.0 起配置在 DSH_HOME/agent-mesh/agents.json；兼容旧的 D:/agent-mesh/agents.json 与环境变量
function agentsFile() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return process.env.AGENT_MESH_AGENTS || path.join(home, 'agent-mesh', 'agents.json')
}

export function meshToken() {
  for (const f of [agentsFile(), 'D:/agent-mesh/agents.json']) {
    try { const t = JSON.parse(fs.readFileSync(f, 'utf8')).token; if (t) return t } catch { /* next */ }
  }
  return process.env.AGENT_MESH_TOKEN || ''
}

export function meshBase() {
  return (process.env.AGENT_MESH_URL || 'http://127.0.0.1:4317').replace(/\/$/, '')
}

// 派活依赖独立的 DSH 插件 @tanson515/agent-mesh 启动网关。缺少它时 fetch 只会报
// 一句 "fetch failed"，大总管/老板都看不出要装什么；给所有调用方统一可照做的提示。
function meshUnavailable(base, error) {
  const cause = error?.cause?.code || error?.cause?.errno || error?.code || ''
  const raw = [String(error?.message || error || 'fetch failed'), cause && !String(error?.message || '').includes(cause) ? cause : '']
    .filter(Boolean)
    .join(' / ')
  const e = new Error(
    `agent-mesh 网关不可用（${base}）：大总管已随包依赖 @tanson515/agent-mesh@0.2.2+（0.3.0+ 支持 DSH 原生会话列表与运行任务取消），但网关没有启动；请检查插件管理器，或单独安装并启用它后重试。原始错误：${raw}`,
  )
  e.code = 'MESH_UNAVAILABLE'
  return e
}

export async function meshFetch(pathname, opts = {}) {
  const token = meshToken() || process.env.AGENT_MESH_TOKEN || ''
  const base = meshBase()
  let res
  try {
    res = await fetch(base + pathname, {
      method: opts.method || 'GET',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs || 20000),
    })
  } catch (error) {
    throw meshUnavailable(base, error)
  }
  const raw = await res.text()
  let data = null
  try { data = JSON.parse(raw) } catch { data = { raw: raw.slice(0, 400) } }
  if (!res.ok) {
    const err = new Error('mesh ' + res.status + ': ' + (data && data.error ? data.error : raw.slice(0, 200)))
    err.status = res.status
    err.data = data
    throw err
  }
  return data
}

// 随包依赖只负责把 agent-mesh 文件带下来；DSH 只激活 profile 里直接安装的 bundle。
// 若用户已经单独安装并启用了 @tanson515/agent-mesh，就沿用那份（不重复挂网关）；
// 没单独启用时由大总管把自己依赖里的 agent-mesh 作为子插件加载。
export function profileUsesStandaloneAgentMesh(profileDir) {
  if (!profileDir) return null
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
    const deps = { ...(manifest?.dependencies || {}), ...(manifest?.optionalDependencies || {}) }
    const bundles = manifest?.dsh?.profile?.bundles
    return Boolean(
      deps['@tanson515/agent-mesh'] &&
      Array.isArray(bundles) &&
      bundles.includes('@tanson515/agent-mesh'),
    )
  } catch {
    return null
  }
}

export function attachBundledAgentMesh(ctx, { log = () => {}, audit = () => {}, load } = {}) {
  let profile = null
  try { profile = ctx?.profileContext || ctx?.get?.('profileContext') } catch { /* ignore */ }
  const standalone = profileUsesStandaloneAgentMesh(profile?.dir)
  // null = 读不到 profile 清单：宁可不自动加载，也不和用户单独装的那份同时抢一个网关。
  if (standalone !== false) return () => {}
  let disposed = false
  let fork = null
  const loader = load || (() => import('@tanson515/agent-mesh'))
  Promise.resolve()
    .then(loader)
    .then((mod) => {
      if (disposed) return
      if (typeof ctx?.plugin !== 'function') throw new Error('当前 DSH 不支持 ctx.plugin，无法加载随包 agent-mesh')
      fork = ctx.plugin(mod, {})
      log('已自动加载随包 @tanson515/agent-mesh（未单独启用独立安装）')
    })
    .catch((e) => {
      if (disposed) return
      const message = String(e?.message || e)
      audit('mesh_autoload_error', message)
      log('随包 @tanson515/agent-mesh 自动加载失败：' + message)
    })
  return () => {
    disposed = true
    try {
      const done = fork?.dispose?.()
      if (done?.catch) done.catch(() => {})
    } catch { /* ignore */ }
    fork = null
  }
}

// mesh 任务状态 → 大总管任务看板状态（todo / doing / waiting / done）
export function meshStatusToTaskStatus(s) {
  if (s === 'done') return 'done'
  if (s === 'error') return 'waiting'
  if (s === 'cancelled') return 'waiting'
  if (s === 'running') return 'doing'
  return 'todo'
}

export function meshResultText(t) {
  if (!t || t.result == null) return ''
  if (typeof t.result === 'string') return t.result
  if (typeof t.result.text === 'string') return t.result.text
  try { return JSON.stringify(t.result) } catch { return String(t.result) }
}
