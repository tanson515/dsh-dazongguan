// 随包工具依赖管理：agent-mesh + dsh-shared-memory。
// 规则（老板 2026-12-27 确认）：没有就安装自带版；用户已装版本更低就更新到自带版；更高/相同沿用用户版本；
// 用户明确停用时尊重停用；安装/更新失败或当前 DSH 不支持管理器时回退用随包依赖作为子插件挂载。
// 工具不可用时，大总管对应功能暂停（不反复尝试失败），由调用方按 status() 降级。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { resolveSharedMemoryTools, detectDshPython } from './experience.js'

const requireFromHere = createRequire(import.meta.url)

export const TOOL_SPECS = [
  { key: 'mesh', name: '@tanson515/agent-mesh', label: 'agent-mesh' },
  { key: 'sharedMemory', name: 'dsh-shared-memory', label: 'shared-memory' },
]

export function parseSemver(v) {
  const s = String(v ?? '').trim().replace(/^v/i, '')
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s)
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] }
}

export function compareSemver(a, b) {
  const pa = parseSemver(a), pb = parseSemver(b)
  if (!pa || !pb) return null
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1
  }
  if (!pa.pre.length && !pb.pre.length) return 0
  if (!pa.pre.length) return 1
  if (!pb.pre.length) return -1
  const n = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < n; i++) {
    const x = pa.pre[i], y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y)
    if (xn && yn) { if (Number(x) !== Number(y)) return Number(x) > Number(y) ? 1 : -1 }
    else if (xn !== yn) return xn ? -1 : 1
    else if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

export function decideToolAction({ installed = false, enabled = false, installedVersion = '', bundledVersion = '' } = {}) {
  const bundled = parseSemver(bundledVersion) ? String(bundledVersion).trim().replace(/^v/i, '') : ''
  if (installed) {
    if (!enabled) return { action: 'disabled', available: false, reason: '用户已独立安装但已停用' }
    if (!bundled) return { action: 'standalone', available: true, mode: 'standalone-no-bundled', reason: '随包版本不可解析，沿用用户已安装版本' }
    const cmp = compareSemver(installedVersion, bundled)
    if (cmp === null) return { action: 'standalone', available: true, mode: 'standalone-unknown-version', reason: `无法比较用户版本 ${installedVersion || '未知'}，沿用用户已安装版本` }
    if (cmp < 0) return { action: 'update', available: false, target: bundled, reason: `用户版本 ${installedVersion} 低于自带版 ${bundled}` }
    if (cmp > 0) return { action: 'standalone', available: true, mode: 'keep-newer', reason: `用户版本 ${installedVersion} 高于自带版 ${bundled}，保持不动` }
    return { action: 'standalone', available: true, mode: 'current', reason: `用户版本与自带版相同（${bundled}）` }
  }
  if (!bundled) return { action: 'unavailable', available: false, reason: '随包依赖缺失/无法解析，且用户未安装' }
  return { action: 'install', available: false, target: bundled, reason: '用户未安装，安装自带版' }
}

export function resolveBundledTool(name) {
  try {
    const entry = requireFromHere.resolve(name)
    const dir = path.dirname(entry)
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    const version = String(pkg.version || '')
    if (!version) return null
    return { name, version, dir, kbScript: path.join(dir, 'scripts', 'kb.py') }
  } catch { return null }
}

export function readProfileToolState(profileDir, name) {
  if (!profileDir) return { known: false, installed: false, enabled: false, version: '', reason: 'profile directory unknown' }
  let manifest
  try { manifest = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8')) } catch { return { known: false, installed: false, enabled: false, version: '', reason: 'profile manifest unreadable' } }
  const deps = { ...(manifest.dependencies || {}), ...(manifest.optionalDependencies || {}) }
  const declared = Object.prototype.hasOwnProperty.call(deps, name)
  const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles.map(String) : []
  let version = ''
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(profileDir, 'node_modules', name, 'package.json'), 'utf8'))
    version = String(pkg.version || '')
  } catch { /* package dir missing/unreadable */ }
  if (!version && declared) {
    const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(String(deps[name] || ''))
    if (m) version = m[1]
  }
  return { known: true, installed: declared, enabled: declared && bundles.includes(name), version }
}

export function defaultProfileDir(ctx) {
  try {
    const pc = ctx?.profileContext || ctx?.get?.('profileContext')
    for (const c of [pc?.dir, pc?.profileDir, pc?.rootDir]) if (typeof c === 'string' && c.trim()) return c
    const envHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const envProfile = process.env.DSH_PROFILE
    if (envProfile) return path.join(envHome, 'profiles', envProfile)
    for (const p of pc?.overlayPaths || []) {
      const m = /(?:^|[\\/])profiles[\\/]([^\\/]+)/.exec(String(p || ''))
      if (m) return path.join(envHome, 'profiles', m[1])
    }
  } catch { /* ignore */ }
  return null
}

function sharedMemoryPluginConfig() {
  try {
    const t = resolveSharedMemoryTools()
    const cfg = {}
    if (t.localRoot) cfg.root = t.localRoot
    if (t.python && t.python !== 'python' && t.python !== 'python3') cfg.python = t.python
    return cfg
  } catch { return {} }
}

export function createToolDependencyManager({ ctx, store = null, log = () => {}, audit = null, loaders = {}, pluginManager = null, profileDir = null, resolveBundled = resolveBundledTool, bundled = null } = {}) {
  const status = {
    mesh: { available: false, state: 'checking', mode: '', bundledVersion: '', installedVersion: '', error: '', reason: '' },
    sharedMemory: { available: false, state: 'checking', mode: '', bundledVersion: '', installedVersion: '', error: '', reason: '' },
  }
  const attached = new Map()
  let disposed = false
  let started = null
  const emit = (type, data = {}) => {
    try {
      if (typeof audit === 'function') audit(type, data)
      else if (store?.appendAudit) store.appendAudit({ type, ...data })
    } catch { /* audit must never break tool setup */ }
  }
  const set = (key, patch) => { status[key] = { ...status[key], ...patch } }
  const getPM = () => {
    if (pluginManager) return pluginManager
    try { return ctx?.get?.('pluginManager') || null } catch { return null }
  }
  const dir = profileDir || defaultProfileDir(ctx)
  const getBundled = (tool) => {
    if (typeof resolveBundled === 'function' && resolveBundled !== resolveBundledTool) return resolveBundled(tool.name)
    if (bundled && bundled[tool.key]) {
      const b = bundled[tool.key]
      if (typeof b === 'string') return { name: tool.name, version: b }
      return { name: tool.name, ...(b || {}), version: String(b?.version || '') }
    }
    return resolveBundledTool(tool.name)
  }
  async function userState(tool) {
    const ps = readProfileToolState(dir, tool.name)
    const pm = getPM()
    if (ps.known) {
      if (!ps.version && pm?.listBundles) {
        try { const list = await pm.listBundles({ names: [tool.name] }); const info = Array.isArray(list) ? list.find((b) => b?.name === tool.name) : null; if (info?.version) ps.version = String(info.version) } catch { /* best effort */ }
      }
      return ps
    }
    // profile 目录未知时，用 Plugin Manager 的 bundle 清单兜底；只有明确 installed 才视为独立安装。
    if (pm?.listBundles) {
      try {
        const list = await pm.listBundles({ names: [tool.name] })
        const info = Array.isArray(list) ? list.find((b) => b?.name === tool.name) : null
        if (info) return { known: true, installed: !!info.installed, enabled: !!info.enabled, version: String(info.version || '') }
      } catch { /* fall through */ }
    }
    return { known: false, installed: false, enabled: false, version: '', reason: '无法确认 profile 状态' }
  }
  async function attachBundled(tool, bundledInfo, fallbackReason = '') {
    if (disposed) return false
    const loader = loaders[tool.key] || (() => import(tool.name))
    let mod
    try { mod = await loader() } catch (e) {
      const error = String(e?.message || e)
      set(tool.key, { available: false, state: 'unavailable', mode: '', error, reason: fallbackReason || error })
      emit('tooldep_attach_error', { tool: tool.key, error: error.slice(0, 300) })
      log(`${tool.label} 随包依赖无法加载：${error}`)
      return false
    }
    if (disposed) return false
    try {
      if (typeof ctx?.plugin !== 'function') throw new Error('当前 DSH 不支持 ctx.plugin，无法加载随包子插件')
      const cfg = tool.key === 'sharedMemory' ? sharedMemoryPluginConfig() : {}
      const fork = ctx.plugin(mod, cfg)
      attached.set(tool.key, fork)
      set(tool.key, { available: true, state: 'ready', mode: 'bundled-fallback', bundledVersion: bundledInfo?.version || '', installedVersion: '', error: '', reason: fallbackReason || '' })
      emit('tooldep_attached', { tool: tool.key, mode: 'bundled-fallback', version: bundledInfo?.version || '', reason: fallbackReason || '' })
      log(`已自动加载随包 ${tool.name}${bundledInfo?.version ? '@' + bundledInfo.version : ''}`)
      return true
    } catch (e) {
      const error = String(e?.message || e)
      set(tool.key, { available: false, state: 'unavailable', mode: '', error, reason: fallbackReason || error })
      emit('tooldep_attach_error', { tool: tool.key, error: error.slice(0, 300) })
      log(`${tool.label} 自动加载失败：${error}`)
      return false
    }
  }
  async function ensureSharedMemoryPythonConfig(tool) {
    if (tool.key !== 'sharedMemory') return
    try {
      const pm = getPM()
      const ce = ctx?.get?.('configEditor')
      if (!ce || typeof ce.entries !== 'function' || typeof ce.editRow !== 'function') return
      const bundledDshPython = detectDshPython()
      const info = resolveSharedMemoryTools()
      const py = info.python && info.python !== 'python' && info.python !== 'python3' ? info.python : bundledDshPython
      if (!py) return
      const entries = ce.entries() || []
      const entry = entries.find((e) => {
        const names = [e?.name, e?.options?.name, e?.moduleName, e?.id].map((x) => String(x || ''))
        return names.some((n) => n === tool.name || n.endsWith(':' + tool.name) || n.endsWith('/' + tool.name))
      })
      if (!entry) return
      await ce.editRow(entry, (current, inherited) => {
        const cur = current && typeof current === 'object' ? current : {}
        const inh = inherited && typeof inherited === 'object' ? inherited : {}
        if (cur.python || inh.python) return cur
        return { ...cur, python: py }
      })
      emit('tooldep_config_python', { tool: tool.key, python: py })
    } catch (e) {
      emit('tooldep_config_error', { tool: tool.key, error: String(e?.message || e).slice(0, 240) })
    }
  }
  async function ensureTool(tool) {
    if (disposed) return
    set(tool.key, { available: false, state: 'checking', mode: '', bundledVersion: '', installedVersion: '', error: '', reason: '' })
    const bundledInfo = getBundled(tool)
    const bundledVersion = bundledInfo?.version || ''
    const us = await userState(tool)
    if (!us.known) {
      set(tool.key, { available: false, state: 'unavailable', mode: 'profile-unknown', bundledVersion, installedVersion: '', error: us.reason || '无法确认 profile 状态', reason: '无法确认用户是否独立安装；为避免重复挂载，停用该工具' })
      emit('tooldep_profile_unknown', { tool: tool.key })
      return
    }
    const decision = decideToolAction({ installed: us.installed, enabled: us.enabled, installedVersion: us.version, bundledVersion })
    set(tool.key, { bundledVersion, installedVersion: us.version || '', reason: decision.reason || '' })
    if (decision.action === 'standalone') {
      set(tool.key, { available: true, state: 'ready', mode: decision.mode || 'standalone', reason: decision.reason || '', installedVersion: us.version || '' })
      emit('tooldep_ready', { tool: tool.key, mode: decision.mode || 'standalone', version: us.version || '', bundledVersion })
      log(`${tool.label} 使用用户已安装版本 ${us.version || '未知'}（${decision.mode || 'standalone'}）`)
      return
    }
    if (decision.action === 'disabled') {
      set(tool.key, { available: false, state: 'disabled', mode: 'standalone-disabled', reason: decision.reason })
      emit('tooldep_disabled', { tool: tool.key, version: us.version || '' })
      return
    }
    if (decision.action === 'unavailable') {
      set(tool.key, { available: false, state: 'unavailable', mode: 'no-bundled', reason: decision.reason })
      emit('tooldep_unavailable', { tool: tool.key, reason: decision.reason })
      return
    }
    const pm = getPM()
    if (decision.action === 'install') {
      if (pm && typeof pm.installBundle === 'function') {
        try {
          const res = await pm.installBundle(`${tool.name}@${bundledVersion}`, { saveExact: true })
          emit('tooldep_install_result', { tool: tool.key, version: bundledVersion, application: res?.application || '', changed: !!res?.changed, error: res?.error ? String(res.error.code || res.error) : '' })
          if (res?.application === 'applied' && !res?.error) {
            set(tool.key, { available: true, state: 'ready', mode: 'installed-standalone', installedVersion: bundledVersion, reason: `已安装自带版 ${bundledVersion}` })
            await ensureSharedMemoryPythonConfig(tool)
            return
          }
          if (res?.application === 'overridden') {
            set(tool.key, { available: false, state: 'disabled', mode: 'standalone-overridden', reason: '安装结果被更高优先级配置停用/覆盖' })
            return
          }
          // failed/cancelled/restart-required：当前会话尚未有独立插件可用，回退随包挂载
        } catch (e) {
          emit('tooldep_install_error', { tool: tool.key, version: bundledVersion, error: String(e?.message || e).slice(0, 300) })
        }
      }
      await attachBundled(tool, bundledInfo, pm ? '独立安装未生效，使用随包副本' : '当前 DSH 不支持运行时安装，使用随包副本')
      return
    }
    if (decision.action === 'update') {
      if (pm && typeof pm.updateBundle === 'function') {
        try {
          const res = await pm.updateBundle(tool.name, bundledVersion)
          const r = res?.result || {}
          emit('tooldep_update_result', { tool: tool.key, from: us.version || '', to: bundledVersion, step: res?.step || '', application: r.application || '', changed: !!r.changed, error: r.error ? String(r.error.code || r.error) : '' })
          if (r.application === 'applied' && !r.error) {
            set(tool.key, { available: true, state: 'ready', mode: 'updated-standalone', installedVersion: bundledVersion, reason: `已从 ${us.version} 更新到自带版 ${bundledVersion}` })
            await ensureSharedMemoryPythonConfig(tool)
            return
          }
          if (r.application === 'overridden') {
            set(tool.key, { available: false, state: 'disabled', mode: 'standalone-overridden', reason: '更新后被更高优先级配置停用/覆盖' })
            return
          }
          // 更新失败/取消/需要重启：若旧独立版仍可用就继续用旧版，绝不双挂；诊断写审计
          set(tool.key, { available: true, state: 'ready', mode: 'standalone-update-failed', installedVersion: us.version || '', error: r.error ? String(r.error.code || r.error) : (r.application || 'update-not-applied'), reason: `更新到 ${bundledVersion} 未生效，继续使用用户旧版 ${us.version || ''}` })
          return
        } catch (e) {
          const error = String(e?.message || e)
          emit('tooldep_update_error', { tool: tool.key, from: us.version || '', to: bundledVersion, error: error.slice(0, 300) })
          set(tool.key, { available: true, state: 'ready', mode: 'standalone-update-failed', installedVersion: us.version || '', error, reason: `更新失败，继续使用用户旧版 ${us.version || ''}` })
          return
        }
      }
      set(tool.key, { available: true, state: 'ready', mode: 'standalone-update-unavailable', installedVersion: us.version || '', reason: `当前 DSH 不支持运行时更新，继续使用用户旧版 ${us.version || ''}` })
      emit('tooldep_update_unavailable', { tool: tool.key, from: us.version || '', to: bundledVersion })
      return
    }
    set(tool.key, { available: false, state: 'unavailable', mode: 'unknown', reason: '未知工具状态' })
  }
  function start() {
    if (started) return started
    started = (async () => {
      for (const tool of TOOL_SPECS) {
        if (disposed) break
        try { await ensureTool(tool) } catch (e) {
          const error = String(e?.message || e)
          set(tool.key, { available: false, state: 'unavailable', mode: 'error', error, reason: error })
          emit('tooldep_error', { tool: tool.key, error: error.slice(0, 300) })
        }
      }
      return status
    })()
    return started
  }
  function dispose() {
    disposed = true
    for (const [key, fork] of attached) {
      try { const done = fork?.dispose?.(); if (done?.catch) done.catch(() => {}) } catch { /* ignore */ }
      attached.delete(key)
    }
  }
  return {
    start,
    dispose,
    status: () => ({ mesh: { ...status.mesh }, sharedMemory: { ...status.sharedMemory } }),
    isAvailable: (key) => !!(status[key] && status[key].available),
    isDisposed: () => disposed,
    _specs: TOOL_SPECS,
  }
}
