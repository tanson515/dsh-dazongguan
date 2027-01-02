// Agent 数据备份（N12）：核心用户数据首次全量、每天增量；内容寻址块存储；备份只增不删。
// 备份目录不放任何密钥到日志；凭证只作为普通文件备份（目录权限限制为当前 Windows 用户）。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { writeRestoreReconcileMarker } from './nightly-reconcile.js'
import { resolveHermesDbPath } from './source-paths.js'

const CHUNK_SIZE = 1024 * 1024
const FORMAT_VERSION = 1
const RETRY_COOLDOWN_MS = 10 * 60 * 1000
const RESTORE_WAIT_MS = 1800

export const BACKUP_CATEGORIES = [
  { id: 'dazongguan', label: '大总管数据' },
  { id: 'dsh', label: 'DSH 数据' },
  { id: 'opencode', label: 'opencode 数据' },
  { id: 'hermes', label: 'Hermes 数据' },
  { id: 'mnemon', label: 'Mnemon 数据' },
]
const CAT_LABEL = Object.fromEntries(BACKUP_CATEGORIES.map((c) => [c.id, c.label]))
const systemExe = (name) => path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', name)

export function defaultBackupDir() {
  return process.platform === 'win32'
    ? path.join('D:\\DSH Workspace', 'dsh-dazongguan-backups')
    : path.join(os.homedir(), 'dsh-dazongguan-backups')
}

export function defaultBackupSettings() {
  return { enabled: false, dir: defaultBackupDir(), dailyAt: '03:00' }
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/

export function sanitizeBackupSettings(input, fallback = defaultBackupSettings()) {
  const d = fallback && typeof fallback === 'object' ? fallback : defaultBackupSettings()
  const x = input && typeof input === 'object' ? input : {}
  const rawDir = String(x.dir ?? d.dir ?? '').trim()
  const dir = rawDir && path.isAbsolute(rawDir) && !rawDir.includes('\0') ? path.resolve(rawDir) : d.dir
  const dailyAt = HHMM.test(String(x.dailyAt ?? '')) ? String(x.dailyAt) : (HHMM.test(String(d.dailyAt ?? '')) ? d.dailyAt : '03:00')
  return { enabled: x.enabled === true, dir, dailyAt }
}

// 每天固定时刻的下一次（本地时区）；错过就在 DSH 之后运行时的第一次 tick 补做。
export function nextDailyAt(ts, hhmm = '03:00') {
  const m = String(hhmm || '03:00').match(HHMM) ? String(hhmm || '03:00') : '03:00'
  const [h, mi] = m.split(':').map(Number)
  const d = new Date(Number(ts) || Date.now())
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, mi, 0, 0)
  if (next.getTime() <= Number(ts)) next.setDate(next.getDate() + 1)
  return next.getTime()
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const nowIso = (ms) => new Date(ms).toISOString()

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(16).slice(2)
  fs.writeFileSync(tmp, JSON.stringify(value), { encoding: 'utf8' })
  try { fs.renameSync(tmp, file) } catch (e) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* own tmp */ }
    throw e
  }
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

function isInside(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}

function relUnix(parent, child) {
  const rel = path.relative(parent, child)
  return rel.split(path.sep).join('/')
}

function safeRel(rel) {
  const s = String(rel || '')
  if (!s || s.startsWith('/') || s.split('/').some((p) => !p || p === '..' || p === '.')) return false
  return !/[\0<>:"|?*]/.test(s)
}

// 核心用户数据：排除可重装的运行时/依赖/工具/缓存/日志。恢复时同样用这份规则决定哪些现有文件属于该类别。
export function resolveBackupInventory({ home = os.homedir(), env = process.env, dataDir, backupDir = '' } = {}) {
  const h = path.resolve(home)
  const dshHome = path.resolve(env.DSH_HOME || path.join(h, '.dsh'))
  const dd = path.resolve(dataDir || path.join(dshHome, 'dazongguan'))
  const configHome = path.resolve(env.XDG_CONFIG_HOME || path.join(h, '.config'))
  const bd = backupDir ? path.resolve(backupDir) : ''
  // Hermes 根目录与读取器共用同一路径规则（显式/环境变量 > 迁移后 D:/hermes > 旧 LOCALAPPDATA 兼容）；
  // DZG_HERMES_MIGRATED_DB 仅用于测试或自定义安装覆盖迁移后的默认位置，避免测试探测真实 D:/hermes。
  const hermesDb = resolveHermesDbPath({ env, home: h, migratedDbPath: env.DZG_HERMES_MIGRATED_DB || undefined })
  const hermesRoot = path.dirname(hermesDb)
  const inv = [
    { id: 'dazongguan', label: CAT_LABEL.dazongguan, roots: [{ key: 'data', kind: 'dazongguan', path: dd }] },
    { id: 'dsh', label: CAT_LABEL.dsh, roots: [{ key: 'dsh', kind: 'dsh', path: dshHome }] },
    {
      id: 'opencode', label: CAT_LABEL.opencode, roots: [
        { key: 'oc-data', kind: 'opencode-data', path: path.join(h, '.local', 'share', 'opencode') },
        { key: 'oc-config', kind: 'opencode-config', path: path.join(configHome, 'opencode') },
      ],
    },
    { id: 'hermes', label: CAT_LABEL.hermes, roots: [{ key: 'hermes', kind: 'hermes', path: hermesRoot }] },
    { id: 'mnemon', label: CAT_LABEL.mnemon, roots: [{ key: 'mnemon', kind: 'mnemon', path: path.join(h, '.mnemon') }] },
  ]
  // 本地 link:/file: 插件（profile 的 package.json）属于不可再生的自定义插件：纳入源码与数据，仅排除依赖/版本库。
  // 目标目录由当前 profile 声明；恢复旧快照时会用清单里记下的根路径找回（见 readManifestAndApply）。
  const seenLinked = new Set()
  const dshCat = inv.find((c) => c.id === 'dsh')
  const profilesDir = path.join(dshHome, 'profiles')
  let profileDirs = []
  try { profileDirs = fs.readdirSync(profilesDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => path.join(profilesDir, e.name)) } catch { /* no profiles */ }
  for (const pdir of profileDirs) {
    const pkg = readJson(path.join(pdir, 'package.json'), null)
    const deps = pkg && pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}
    for (const val of Object.values(deps)) {
      if (typeof val !== 'string' || !/^(?:link:|file:)/.test(val)) continue
      const target = path.resolve(pdir, val.replace(/^(?:link:|file:)/, ''))
      if (seenLinked.has(target)) continue
      seenLinked.add(target)
      if (target === path.parse(target).root || target === h || isInside(target, h) || isInside(dshHome, target) || isInside(target, dshHome)) continue
      if (bd && (isInside(target, bd) || isInside(bd, target))) continue
      let st = null
      try { st = fs.statSync(target) } catch { /* missing */ }
      if (!st || !st.isDirectory()) continue
      const key = 'link-' + crypto.createHash('sha1').update(process.platform === 'win32' ? target.toLowerCase() : target).digest('hex').slice(0, 10)
      dshCat.roots.push({ key, kind: 'custom-plugin', path: target })
    }
  }
  return attachRootExclusions(inv, { dataDir: dd, backupDir: bd })
}

function attachRootExclusions(inv, { dataDir, backupDir }) {
  const dd = path.resolve(dataDir)
  const bd = backupDir ? path.resolve(backupDir) : ''
  for (const cat of inv) {
    for (const root of cat.roots) {
      const backupRel = bd && isInside(root.path, bd) ? relUnix(root.path, bd) : ''
      const dataRel = root.kind === 'dsh' && isInside(root.path, dd) ? relUnix(root.path, dd) : ''
      root.exclude = (rel, isDir) => {
        if (backupRel && (rel === backupRel || rel.startsWith(backupRel + '/'))) return true
        if (dataRel && (rel === dataRel || rel.startsWith(dataRel + '/'))) return true
        if (root.kind === 'dazongguan' || root.kind === 'mnemon' || root.kind === 'opencode-config') return rel.split('/').includes('node_modules')
        const seg = rel.split('/')
        const top = seg[0]
        if (seg.includes('node_modules') || seg.includes('__pycache__') || seg.includes('.git')) return true
        if (root.kind === 'dsh') {
          if (['cache', 'logs', 'dsh-ops', 'dsh-runtimes', 'dsh-windows-mcp', 'dsh-market'].includes(top)) return true
          if (seg.includes('.plugin-manager') || seg.includes('.dsh-market')) return true
        } else if (root.kind === 'opencode-data') {
          if (top === 'log' || top === 'logs') return true
          if (rel === 'opencode.db-wal' || rel === 'opencode.db-shm' || rel === 'opencode.db-journal') return true
        } else if (root.kind === 'hermes') {
          if (['hermes-agent', 'tools', 'installs', 'cache', 'logs', 'runtime', 'backups', '.curator_backups', 'node_modules'].includes(top)) return true
          if (rel === 'models_dev_cache.json' || rel === '.disk_reserve') return true
          if (/^state\.db(?:$|[-.])/.test(rel) && rel !== 'state.db') return true
          if (/\.(?:pyc|pyo)$/.test(rel)) return true
        } else if (root.kind === 'custom-plugin') {
          if (seg.includes('.cache') || seg.includes('.pnpm-store')) return true
        }
        return false
      }
    }
  }
  return inv
}

function sqliteEntry(rootKind, rel) {
  return (rootKind === 'opencode-data' && rel === 'opencode.db') || (rootKind === 'hermes' && rel === 'state.db')
}

function listIncludedFiles(root) {
  const files = []
  const dirs = []
  const walk = (abs, rel) => {
    let entries
    try { entries = fs.readdirSync(abs, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const childRel = rel ? rel + '/' + e.name : e.name
      if (e.isSymbolicLink()) continue
      const childAbs = path.join(abs, e.name)
      if (e.isDirectory()) {
        if (root.exclude(childRel, true)) continue
        dirs.push(childRel)
        walk(childAbs, childRel)
      } else if (e.isFile()) {
        if (root.exclude(childRel, false)) continue
        let st
        try { st = fs.statSync(childAbs) } catch { continue }
        files.push({ abs: childAbs, rel: childRel, size: st.size, mtimeMs: st.mtimeMs, mode: st.mode })
      }
    }
  }
  walk(root.path, '')
  return { files, dirs }
}

function objectFile(dir, hash) {
  if (!/^[a-f0-9]{64}$/.test(String(hash))) throw new Error('非法备份块哈希')
  return path.join(dir, 'objects', hash.slice(0, 2), hash.slice(2))
}

function storeObject(dir, buf) {
  const hash = sha256(buf)
  const fp = objectFile(dir, hash)
  if (fs.existsSync(fp)) return { hash, newBytes: 0, created: false }
  fs.mkdirSync(path.dirname(fp), { recursive: true })
  const gz = zlib.gzipSync(buf, { level: 1 })
  const payload = gz.length + 1 < buf.length + 1
    ? Buffer.concat([Buffer.from([1]), gz])
    : Buffer.concat([Buffer.from([0]), buf])
  const tmp = fp + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
  fs.writeFileSync(tmp, payload)
  try {
    fs.renameSync(tmp, fp)
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* own tmp */ }
    if (!fs.existsSync(fp)) throw e
  }
  return { hash, newBytes: payload.length, created: true }
}

function readObject(dir, hash) {
  const raw = fs.readFileSync(objectFile(dir, hash))
  if (!raw.length) throw new Error('备份块为空')
  const flag = raw[0]
  const body = raw.subarray(1)
  const buf = flag === 1 ? zlib.gunzipSync(body) : body
  if (flag !== 0 && flag !== 1) throw new Error('备份块格式损坏')
  if (sha256(buf) !== hash) throw new Error('备份块校验失败')
  return buf
}

async function chunkToStore(abs, backupDir) {
  const chunks = []
  let size = 0
  let newBytes = 0
  let newChunks = 0
  const fh = await fs.promises.open(abs, 'r')
  try {
    while (true) {
      const buf = Buffer.allocUnsafe(CHUNK_SIZE)
      let filled = 0
      while (filled < CHUNK_SIZE) {
        const { bytesRead } = await fh.read(buf, filled, CHUNK_SIZE - filled, null)
        if (!bytesRead) break
        filled += bytesRead
      }
      if (!filled) break
      const part = filled === CHUNK_SIZE ? buf : buf.subarray(0, filled)
      const stored = storeObject(backupDir, part)
      chunks.push(stored.hash)
      newBytes += stored.newBytes
      if (stored.created) newChunks += 1
      size += filled
    }
  } finally { await fh.close() }
  return { chunks, size, newBytes, newChunks }
}

async function vacuumSqlite(abs, dest) {
  const { DatabaseSync } = await import('node:sqlite')
  let db = null
  try {
    db = new DatabaseSync(abs, { readOnly: true })
    db.prepare('VACUUM INTO ?').run(dest)
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

function manifestFile(dir, id) { return path.join(dir, 'snapshots', String(id) + '.json') }
function metaFile(dir, id) { return path.join(dir, 'snapshots', String(id) + '.meta.json') }

function listMetas(dir) {
  const out = []
  let names = []
  try { names = fs.readdirSync(path.join(dir, 'snapshots')).filter((n) => n.endsWith('.meta.json')) } catch { return out }
  for (const n of names.sort().reverse()) {
    const m = readJson(path.join(dir, 'snapshots', n), null)
    if (m && m.id && m.categories && typeof m.categories === 'object') out.push(m)
  }
  return out
}

function latestManifest(dir) {
  let names = []
  try { names = fs.readdirSync(path.join(dir, 'snapshots')).filter((n) => n.endsWith('.json') && !n.endsWith('.meta.json')) } catch { return null }
  for (const n of names.sort().reverse()) {
    const m = readJson(path.join(dir, 'snapshots', n), null)
    if (m && m.id && Array.isArray(m.files)) return m
  }
  return null
}

function loadManifest(dir, id) {
  if (!/^[A-Za-z0-9TZ-]+$/.test(String(id))) throw new Error('备份编号无效')
  const m = readJson(manifestFile(dir, id), null)
  if (!m || m.id !== id || !Array.isArray(m.files)) throw new Error('找不到完整备份清单')
  return m
}

function ensureOwnerOnly(dir, secure, log = () => {}) {
  if (!secure) return
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700) } catch { /* ignore */ }
    return
  }
  const marker = path.join(dir, '.owner-only')
  if (fs.existsSync(marker)) return
  let sid = ''
  try {
    const w = spawnSync(systemExe('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
    sid = String(w.stdout || '').match(/S-1-[0-9-]+/)?.[0] || ''
  } catch { /* ignore */ }
  if (!sid) throw new Error('无法取得当前 Windows 用户 SID，备份目录未创建以防权限过宽')
  // 不要 /T：/T 会把 OI/CI 模式直接套到每个既有文件上，反而可能使子文件只剩继承来源标记。
  // 只改目录 DACL；新建/既有子对象通过 Windows 的父子继承自动获得这条仅当前用户的 ACE。
  const r = spawnSync(systemExe('icacls.exe'), [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/Q'], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  if (r.status !== 0) throw new Error('无法把备份目录限制为当前用户：' + String(r.stderr || r.stdout || '').trim().slice(0, 160))
  fs.writeFileSync(marker, 'owner-only\n', { encoding: 'utf8' })
  log('已把备份目录权限限制为当前 Windows 用户')
}

function ensureBackupDir(dir, secure) {
  fs.mkdirSync(dir, { recursive: true })
  ensureOwnerOnly(dir, secure)
}

function formatBytes(n) {
  const x = Number(n) || 0
  if (x < 1024) return x + 'B'
  if (x < 1024 ** 2) return (x / 1024).toFixed(1) + 'KB'
  if (x < 1024 ** 3) return (x / 1024 ** 2).toFixed(1) + 'MB'
  return (x / 1024 ** 3).toFixed(2) + 'GB'
}

export function backupSnapshotSizeLabel(snapshot) {
  const total = formatBytes(Number(snapshot?.totalBytes) || 0)
  const hasNew = snapshot && typeof snapshot.newBytes === 'number' && Number.isFinite(snapshot.newBytes)
  if (!hasNew) return `可还原总计 ${total}（旧备份摘要未保存本次新增细节）`
  const chunks = Number.isFinite(Number(snapshot.newChunks)) ? `（${Number(snapshot.newChunks)} 个新块）` : ''
  return `本次新增 ${formatBytes(snapshot.newBytes)}${chunks}；可还原总计 ${total}`
}

function restoreResultFile(dir) { return path.join(dir, 'restore-result.json') }
function readStatus(dir) {
  const s = readJson(path.join(dir, 'status.json'), {})
  return s && typeof s === 'object' ? s : {}
}

function readManifestAndApply({ backupDir, manifest, categories, dataDir, home, env }) {
  const selected = new Set(categories)
  if (!selected.size) throw new Error('至少勾选一个要还原的类别')
  for (const c of selected) if (!CAT_LABEL[c]) throw new Error('未知的还原类别：' + c)
  const curInv = resolveBackupInventory({ home, env, dataDir, backupDir })
  const inv = curInv.map((c) => {
    if (!selected.has(c.id) || !Array.isArray(manifest.roots)) return c
    const extras = []
    for (const r of manifest.roots) {
      if (r.cat !== c.id || r.kind !== 'custom-plugin' || r.cat !== 'dsh') continue
      if (!r.key || !/^link-[a-f0-9]{10}$/.test(r.key) || typeof r.path !== 'string' || !path.isAbsolute(r.path)) continue
      if (c.roots.some((x) => x.key === r.key)) continue
      extras.push({ key: r.key, kind: 'custom-plugin', path: path.resolve(r.path) })
    }
    return extras.length ? { ...c, roots: [...c.roots, ...extras] } : c
  })
  attachRootExclusions(inv, { dataDir, backupDir })
  const plan = []
  for (const c of inv) {
    if (!selected.has(c.id)) continue
    const byKey = new Map(c.roots.map((r) => [r.key, r]))
    const targetByRoot = new Map()
    for (const f of manifest.files.filter((x) => x.cat === c.id)) {
      const root = byKey.get(f.root)
      if (!root) throw new Error(`备份清单含未知根 ${f.root}`)
      if (!safeRel(f.rel)) throw new Error('备份清单含非法路径')
      if (!Array.isArray(f.chunks)) throw new Error('备份清单缺少块列表')
      for (const h of f.chunks) if (!fs.existsSync(objectFile(backupDir, h))) throw new Error('备份块缺失，未开始还原')
      if (!targetByRoot.has(root.key)) targetByRoot.set(root.key, new Map())
      targetByRoot.get(root.key).set(f.rel, f)
    }
    for (const root of c.roots) plan.push({ root, target: targetByRoot.get(root.key) || new Map() })
  }
  let restoredFiles = 0
  let restoredBytes = 0
  let removed = 0
  let tmpSeq = 0
  for (const { root, target } of plan) {
    let current = { files: [] }
    if (fs.existsSync(root.path)) current = listIncludedFiles(root)
    for (const f of current.files) {
      if (target.has(f.rel)) continue
      fs.rmSync(f.abs, { force: true })
      removed += 1
    }
    fs.mkdirSync(root.path, { recursive: true })
    for (const [rel, entry] of target) {
      const abs = path.join(root.path, ...rel.split('/'))
      if (!isInside(root.path, abs)) throw new Error('还原路径越界')
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      const tmp = path.join(path.dirname(abs), `.dazongguan-restore-${process.pid}-${process.pid ? (++tmpSeq) : 0}.tmp`)
      let out = null
      try {
        out = fs.openSync(tmp, 'w')
        let total = 0
        for (const hash of entry.chunks) {
          const buf = readObject(backupDir, hash)
          fs.writeSync(out, buf)
          total += buf.length
        }
        fs.closeSync(out); out = null
        if (total !== Number(entry.size)) throw new Error('还原文件大小不符')
        try { fs.renameSync(tmp, abs) }
        catch (e) {
          try { fs.rmSync(abs, { force: true }) } catch { /* replaced below */ }
          fs.renameSync(tmp, abs)
        }
        try { fs.utimesSync(abs, new Date(entry.mtimeMs || Date.now()), new Date(entry.mtimeMs || Date.now())) } catch { /* optional */ }
        if (process.platform !== 'win32' && entry.mode) { try { fs.chmodSync(abs, entry.mode & 0o777) } catch { /* optional */ } }
        if (entry.sqlite) for (const suffix of ['-wal', '-shm', '-journal']) {
          const side = abs + suffix
          if (fs.existsSync(side)) { fs.rmSync(side, { force: true }); removed += 1 }
        }
        restoredFiles += 1
        restoredBytes += Number(entry.size) || 0
      } finally {
        if (out !== null) { try { fs.closeSync(out) } catch { /* ignore */ } }
        try { if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true }) } catch { /* own tmp */ }
      }
    }
  }
  return { files: restoredFiles, bytes: restoredBytes, removed }
}

function buildManifestSummary(manifest) {
  const out = {
    id: manifest.id,
    createdAt: manifest.createdAt,
    type: manifest.type,
    reason: manifest.reason || '',
    fileCount: manifest.files.length,
    totalBytes: manifest.files.reduce((n, f) => n + (Number(f.size) || 0), 0),
    categories: manifest.categories || {},
    warningCount: Array.isArray(manifest.warnings) ? manifest.warnings.length : 0,
  }
  if (Number.isFinite(Number(manifest.newBytes))) out.newBytes = Number(manifest.newBytes)
  if (Number.isFinite(Number(manifest.newChunks))) out.newChunks = Number(manifest.newChunks)
  if (manifest.previousId) out.previousId = manifest.previousId
  return out
}

export function createBackupService(options = {}) {
  const store = options.store
  const dataDir = path.resolve(options.dataDir || store?.dataDir || path.join(os.homedir(), '.dsh', 'dazongguan'))
  const home = path.resolve(options.home || os.homedir())
  const env = options.env || process.env
  const secure = options.secure !== false
  const auditEvent = options.audit || ((entry) => { try { store?.appendAudit?.(entry) } catch { /* ignore */ } })
  const platform = options.platform || process.platform
  const autoRestartSupported = options.autoRestartSupported !== undefined
    ? options.autoRestartSupported
    : platform === 'win32' && env.DSH_PROFILE === 'desktop' && !!env.DSH_NODE_EXECUTABLE
  const launchRestoreWorker = options.launchRestoreWorker || defaultLaunchRestoreWorker
  let busy = false
  let progress = null

  function cfgOf(settings) { return sanitizeBackupSettings(settings?.backup) }

  function scheduleState(settings, now = Date.now()) {
    const cfg = cfgOf(settings)
    if (!cfg.enabled) return { enabled: false, due: false, nextDueAt: 0 }
    const metas = listMetas(cfg.dir)
    const latest = metas[0] || null
    const status = readStatus(cfg.dir)
    if (!latest) {
      if (status.lastAttemptAt && status.lastAttemptOk === false && now - Number(status.lastAttemptAt) < RETRY_COOLDOWN_MS) {
        return { enabled: true, due: false, nextDueAt: Number(status.lastAttemptAt) + RETRY_COOLDOWN_MS, latest: null }
      }
      return { enabled: true, due: true, nextDueAt: now, latest: null }
    }
    const at = nextDailyAt(latest.createdAt, cfg.dailyAt)
    if (now < at) return { enabled: true, due: false, nextDueAt: at, latest }
    if (status.lastAttemptAt && status.lastAttemptOk === false && now - Number(status.lastAttemptAt) < RETRY_COOLDOWN_MS) {
      return { enabled: true, due: false, nextDueAt: Number(status.lastAttemptAt) + RETRY_COOLDOWN_MS, latest }
    }
    return { enabled: true, due: true, nextDueAt: at, latest }
  }

  function getStatus(settings = store?.loadSettings?.() || {}, now = Date.now()) {
    const cfg = cfgOf(settings)
    const snapshots = listMetas(cfg.dir)
    const status = readStatus(cfg.dir)
    const schedule = scheduleState(settings, now)
    const lastRestore = readJson(restoreResultFile(cfg.dir), null)
    return {
      enabled: cfg.enabled,
      dir: cfg.dir,
      dailyAt: cfg.dailyAt,
      categories: BACKUP_CATEGORIES,
      snapshots: snapshots.slice(0, 30),
      totalSnapshots: snapshots.length,
      latest: snapshots[0] || null,
      due: schedule.due,
      nextDueAt: schedule.nextDueAt,
      running: busy,
      progress: progress ? { ...progress } : null,
      lastAttemptAt: Number(status.lastAttemptAt) || 0,
      lastAttemptOk: typeof status.lastAttemptOk === 'boolean' ? status.lastAttemptOk : null,
      lastError: String(status.lastError || ''),
      lastSuccessAt: Number(status.lastSuccessAt) || 0,
      lastSnapshotId: status.lastSnapshotId || '',
      lastType: status.lastType || '',
      lastDurationMs: Number(status.lastDurationMs) || 0,
      objectBytes: Number(status.objectBytes) || 0,
      lastRestore,
      autoRestartSupported,
    }
  }

  async function runNow(reason = 'manual', runOptions = {}) {
    if (busy) return { ok: false, busy: true }
    const settings = runOptions.settings || store?.loadSettings?.() || {}
    const cfg = cfgOf(settings)
    if (!cfg.enabled && runOptions.force !== true) throw new Error('备份开关未开启')
    busy = true
    const startedAt = Date.now()
    const dir = cfg.dir
    let tmpDir = null
    progress = { running: true, phase: 'preparing', done: 0, totalFiles: 0, files: 0, bytesDone: 0, totalBytes: 0, startedAt }
    try {
      ensureBackupDir(dir, secure)
      const inv = resolveBackupInventory({ home, env, dataDir, backupDir: dir })
      const prev = runOptions.previousManifest || latestManifest(dir)
      const prevByKey = new Map((prev?.files || []).map((f) => [`${f.cat}\u0000${f.root}\u0000${f.rel}`, f]))
      const scan = []
      for (const cat of inv) for (const root of cat.roots) {
        const listed = listIncludedFiles(root)
        for (const f of listed.files) scan.push({ cat: cat.id, catLabel: cat.label, root, ...f })
      }
      progress.phase = 'backup'
      progress.totalFiles = scan.length
      progress.files = scan.length
      progress.totalBytes = scan.reduce((n, f) => n + (Number(f.size) || 0), 0)
      tmpDir = fs.mkdtempSync(path.join(dir, '.tmp-run-'))
      const files = []
      const warnings = []
      let newBytes = 0
      let newChunks = 0
      for (const task of scan) {
        const key = `${task.cat}\u0000${task.root.key}\u0000${task.rel}`
        const prevEntry = prevByKey.get(key)
        const sqlite = sqliteEntry(task.root.kind, task.rel)
        try {
          if (!sqlite && prevEntry && Array.isArray(prevEntry.chunks) && Number(prevEntry.size) === Number(task.size) && Math.abs(Number(prevEntry.mtimeMs) - Number(task.mtimeMs)) < 1.5) {
            files.push({ cat: task.cat, root: task.root.key, rel: task.rel, size: task.size, mtimeMs: task.mtimeMs, mode: task.mode, chunks: prevEntry.chunks })
          } else if (sqlite) {
            const temp = path.join(tmpDir, task.root.key + '-' + sha256(task.rel).slice(0, 8) + '.sqlite')
            await vacuumSqlite(task.abs, temp)
            const st = fs.statSync(temp)
            const ch = await chunkToStore(temp, dir)
            newBytes += ch.newBytes
            newChunks += ch.newChunks
            files.push({ cat: task.cat, root: task.root.key, rel: task.rel, size: ch.size, mtimeMs: task.mtimeMs, mode: task.mode, sqlite: true, chunks: ch.chunks })
          } else {
            let last = null
            let stable = false
            for (let attempt = 0; attempt < 3; attempt++) {
              const before = fs.statSync(task.abs)
              const ch = await chunkToStore(task.abs, dir)
              const after = fs.statSync(task.abs)
              newBytes += ch.newBytes
              newChunks += ch.newChunks
              last = { ch, mtimeMs: after.mtimeMs }
              if (after.size === ch.size && after.size === before.size && Math.abs(after.mtimeMs - before.mtimeMs) < 1.5) { stable = true; break }
              await new Promise((r) => setTimeout(r, 80))
            }
            if (!stable) warnings.push({ cat: task.cat, root: task.root.key, rel: task.rel, reason: '文件读取时持续变化，已保存读取到的版本' })
            files.push({ cat: task.cat, root: task.root.key, rel: task.rel, size: last.ch.size, mtimeMs: stable ? last.mtimeMs : 0, mode: task.mode, chunks: last.ch.chunks })
          }
        } catch (e) {
          warnings.push({ cat: task.cat, root: task.root.key, rel: task.rel, reason: '读取失败：' + String(e?.message || e).slice(0, 140) })
        }
        progress.done += 1
        progress.bytesDone += Number(task.size) || 0
      }
      progress.phase = 'finishing'
      const categories = {}
      for (const cat of inv) {
        const rows = files.filter((f) => f.cat === cat.id)
        categories[cat.id] = { label: cat.label, fileCount: rows.length, bytes: rows.reduce((n, f) => n + (Number(f.size) || 0), 0) }
      }
      const baseId = nowIso(startedAt).replace(/[-:.]/g, '')
      let id = baseId
      for (let i = 1; fs.existsSync(manifestFile(dir, id)) || fs.existsSync(metaFile(dir, id)); i++) id = baseId + '-' + i
      const manifest = {
        version: FORMAT_VERSION, id, createdAt: startedAt, type: prev ? 'incremental' : 'full', reason,
        previousId: prev?.id || null, newBytes, newChunks, categories, files, warnings,
        roots: inv.flatMap((cat) => cat.roots.map((root) => ({ key: root.key, cat: cat.id, kind: root.kind, path: root.path }))),
      }
      writeJsonAtomic(manifestFile(dir, id), manifest)
      writeJsonAtomic(metaFile(dir, id), buildManifestSummary(manifest))
      const oldStatus = readStatus(dir)
      const status = {
        ...oldStatus,
        lastAttemptAt: startedAt, lastAttemptOk: true, lastError: '', lastSuccessAt: Date.now(),
        lastSnapshotId: id, lastType: manifest.type, lastDurationMs: Date.now() - startedAt,
        objectBytes: (Number(oldStatus.objectBytes) || 0) + newBytes,
      }
      writeJsonAtomic(path.join(dir, 'status.json'), status)
      auditEvent({ type: 'backup_done', reason, snapshotId: id, backupType: manifest.type, files: files.length, bytes: status.objectBytes ? files.reduce((n, f) => n + f.size, 0) : 0, newBytes, newChunks, warnings: warnings.length, durationMs: status.lastDurationMs })
      return { ok: true, snapshot: buildManifestSummary(manifest), manifest, warnings, newBytes, newChunks }
    } catch (e) {
      const oldStatus = readStatus(dir)
      try { writeJsonAtomic(path.join(dir, 'status.json'), { ...oldStatus, lastAttemptAt: startedAt, lastAttemptOk: false, lastError: String(e?.message || e).slice(0, 500), lastDurationMs: Date.now() - startedAt }) } catch { /* ignore */ }
      auditEvent({ type: 'backup_failed', reason, error: String(e?.message || e).slice(0, 300) })
      throw e
    } finally {
      if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* own tmp */ } }
      busy = false
      progress = null
    }
  }

  function kick(settings, now = Date.now(), kickOptions = {}) {
    const reason = kickOptions.reason || 'scheduled'
    if (busy) return { started: false, busy: true }
    const cfg = cfgOf(settings)
    if (!cfg.enabled && kickOptions.force !== true) return { started: false, disabled: true }
    if (kickOptions.force !== true) {
      const sch = scheduleState(settings, now)
      if (!sch.due) return { started: false, nextDueAt: sch.nextDueAt }
    }
    const promise = runNow(reason, { settings, force: true })
    promise.catch(() => { /* status + audit already recorded by runNow */ })
    return { started: true, promise }
  }

  function tick(settings, now = Date.now()) { return kick(settings, now, { reason: 'scheduled' }) }

  function restoreSnapshot(id, categories, restoreOptions = {}) {
    const dir = restoreOptions.dir || cfgOf(restoreOptions.settings || store?.loadSettings?.() || {}).dir
    const manifest = loadManifest(dir, id)
    const result = readManifestAndApply({
      backupDir: dir, manifest, categories,
      dataDir: restoreOptions.dataDir || dataDir,
      home: restoreOptions.home || home,
      env: restoreOptions.env || env,
    })
    return { ...result, snapshotId: id, categories: [...categories] }
  }

  function requestRestore({ snapshotId, categories, settings = store?.loadSettings?.() || {}, now = Date.now() } = {}) {
    if (busy) throw new Error('备份正在进行，请等它结束再还原')
    const cfg = cfgOf(settings)
    const dir = cfg.dir
    const cats = [...new Set(Array.isArray(categories) ? categories.map(String) : [])]
    if (!cats.length) throw new Error('至少勾选一个要还原的类别')
    for (const c of cats) if (!CAT_LABEL[c]) throw new Error('未知的还原类别：' + c)
    if (!autoRestartSupported) throw new Error('当前运行方式不支持自动结束/重启 DSH；请在 DSH 桌面版里使用一键还原')
    const manifest = loadManifest(dir, snapshotId)
    for (const f of manifest.files) {
      if (!cats.includes(f.cat)) continue
      if (!Array.isArray(f.chunks)) throw new Error('备份清单缺少块列表，不能还原')
      for (const h of f.chunks) if (!fs.existsSync(objectFile(dir, h))) throw new Error('备份块缺失，不能还原')
    }
    const jobId = nowIso(now).replace(/[-:.]/g, '') + '-' + crypto.randomBytes(3).toString('hex')
    const restoreDir = path.join(dir, 'restore')
    fs.mkdirSync(path.join(restoreDir, 'logs'), { recursive: true })
    const job = {
      version: 1, jobId, createdAt: now, backupDir: dir, snapshotId, categories: cats, dataDir, home,
      env: {
        DSH_HOME: env.DSH_HOME || '', LOCALAPPDATA: env.LOCALAPPDATA || '', XDG_CONFIG_HOME: env.XDG_CONFIG_HOME || '',
        DZG_HERMES_DB: resolveHermesDbPath({ env, home, migratedDbPath: env.DZG_HERMES_MIGRATED_DB || undefined }),
      },
      rootPid: options?.rootPid ?? process.ppid,
      restartExe: options?.restartExe || env.DSH_NODE_EXECUTABLE || process.execPath,
      logPath: path.join(restoreDir, 'logs', jobId + '.log'),
    }
    const jobPath = path.join(restoreDir, 'job-' + jobId + '.json')
    writeJsonAtomic(jobPath, job)
    auditEvent({ type: 'backup_restore_requested', jobId, snapshotId, categories: cats })
    let launched
    try { launched = launchRestoreWorker(jobPath, job) } catch (e) {
      auditEvent({ type: 'backup_restore_launch_failed', jobId, error: String(e?.message || e).slice(0, 200) })
      throw e
    }
    return { ok: true, scheduled: true, jobId, snapshotId, categories: cats, willRestart: true, launched: !!launched, message: '已安排还原：独立助手会先备份现网数据，再结束 DSH、写回所选类别，并自动重启 DSH。' }
  }

  return { getStatus, scheduleState, runNow, kick, tick, restoreSnapshot, requestRestore, listSnapshots: (settings) => listMetas(cfgOf(settings).dir), get cfg() { return cfgOf(store?.loadSettings?.() || {}) } }
}

function defaultLaunchRestoreWorker(jobPath) {
  const worker = fileURLToPath(new URL('./backup-restore-worker.mjs', import.meta.url))
  const child = spawn(process.execPath, [worker, jobPath], {
    detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  if (!child.pid) throw new Error('无法启动还原助手进程')
  child.unref()
  return true
}

function waitMs(ms) { return new Promise((r) => setTimeout(r, ms)) }

function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

async function defaultStopDsh(job) {
  if (!job.rootPid || !Number.isInteger(Number(job.rootPid))) throw new Error('缺少要重启的 DSH 进程 PID')
  const pid = Number(job.rootPid)
  const tl = spawnSync(systemExe('tasklist.exe'), ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  const image = String(tl.stdout || '').match(/^"([^"]+)"/)?.[1] || ''
  const expected = path.basename(String(job.restartExe || '')).toLowerCase()
  if (!image || image.toLowerCase() !== expected) throw new Error(`拒绝结束进程 ${pid}：它不是预期的 DSH 进程（${image || '未找到'}）`)
  const r = spawnSync(systemExe('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  if (r.error) throw r.error
  if (r.status !== 0 && pidAlive(pid)) throw new Error('结束 DSH 失败：' + String(r.stderr || r.stdout || '').trim().slice(0, 200))
  for (let i = 0; i < 60; i++) { if (!pidAlive(pid)) return; await waitMs(250) }
  if (pidAlive(pid)) throw new Error('DSH 进程在等待后仍未退出')
}

async function defaultStartDsh(job) {
  if (!job.restartExe || !fs.existsSync(job.restartExe)) throw new Error('找不到 DSH 可执行文件，无法自动重启')
  const e = { ...process.env }
  delete e.ELECTRON_RUN_AS_NODE
  delete e.DAZONGGUAN_RESTORE_CHILD
  const child = spawn(job.restartExe, [], { cwd: path.dirname(job.restartExe), detached: true, stdio: 'ignore', windowsHide: false, env: e })
  if (!child.pid) throw new Error('重启 DSH 失败')
  child.unref()
}

export async function runRestoreWorkerProcess(jobPath, hooks = {}) {
  const job = readJson(jobPath, null)
  if (!job || !job.jobId) throw new Error('还原任务文件损坏')
  const log = (line) => { try { fs.appendFileSync(job.logPath, new Date().toISOString() + ' ' + line + '\n', 'utf8') } catch { /* ignore */ } }
  const sleep = hooks.sleep || waitMs
  const stopDsh = hooks.stopDsh || defaultStopDsh
  const startDsh = hooks.startDsh || defaultStartDsh
  const applyRestore = hooks.applyRestore || ((service, id, cats, opts) => service.restoreSnapshot(id, cats, opts))
  const secure = hooks.secure !== undefined ? hooks.secure : true
  const wait = hooks.waitMs !== undefined ? hooks.waitMs : RESTORE_WAIT_MS
  const settings = { backup: { enabled: true, dir: job.backupDir, dailyAt: job.dailyAt || '03:00' } }
  const miniStore = { dataDir: job.dataDir, loadSettings: () => settings, appendAudit: (entry) => log('audit ' + JSON.stringify(entry)) }
  const envFor = { ...process.env, ...(job.env || {}) }
  // 旧还原任务（job.env 未带 DZG_HERMES_DB）也统一按同一路径规则确定 Hermes 根目录。
  if (!envFor.DZG_HERMES_DB) envFor.DZG_HERMES_DB = resolveHermesDbPath({ env: envFor, home: job.home || os.homedir() })
  const svc = createBackupService({ store: miniStore, dataDir: job.dataDir, home: job.home, env: envFor, secure, autoRestartSupported: true, audit: miniStore.appendAudit })
  const startedAt = Date.now()
  const result = {
    version: 1, jobId: job.jobId, snapshotId: job.snapshotId, categories: job.categories,
    startedAt, finishedAt: 0, ok: false, error: '', safetySnapshotId: '', restored: null, rollback: null, restart: null,
  }
  await sleep(wait)
  log('restore job start snapshot=' + job.snapshotId + ' categories=' + job.categories.join(','))
  try {
    await stopDsh(job)
    log('DSH stopped')
  } catch (e) {
    result.error = '停止 DSH 失败：' + String(e?.message || e)
    result.finishedAt = Date.now()
    log(result.error)
    try { writeJsonAtomic(restoreResultFile(job.backupDir), result) } catch { /* ignore */ }
    return result
  }
  try {
    const safety = await svc.runNow('pre-restore', { force: true, settings })
    result.safetySnapshotId = safety.snapshot.id
    log('pre-restore safety snapshot ' + result.safetySnapshotId)
    result.restored = applyRestore(svc, job.snapshotId, job.categories, { dir: job.backupDir, settings, dataDir: job.dataDir, home: job.home, env: envFor })
    result.ok = true
    log('restore applied files=' + result.restored.files)
  } catch (e) {
    result.error = String(e?.message || e)
    log('restore failed: ' + result.error)
    if (result.safetySnapshotId) {
      try {
        const rb = svc.restoreSnapshot(result.safetySnapshotId, job.categories, { dir: job.backupDir, settings, dataDir: job.dataDir, home: job.home, env: envFor })
        result.rollback = { ok: true, ...rb }
        log('rollback ok files=' + rb.files)
      } catch (re) {
        result.rollback = { ok: false, error: String(re?.message || re) }
        log('rollback failed: ' + result.rollback.error)
      }
    }
  }
  try {
    fs.appendFileSync(path.join(job.dataDir, 'audit.jsonl'), JSON.stringify({ ts: Date.now(), type: result.ok ? 'backup_restore_done' : 'backup_restore_failed', jobId: job.jobId, snapshotId: job.snapshotId, categories: job.categories, error: result.error || undefined, rollbackOk: result.rollback ? result.rollback.ok : undefined, safetySnapshotId: result.safetySnapshotId || undefined }) + '\n', 'utf8')
  } catch { /* ignore */ }
  if (result.ok) {
    // N16：还原成功后、重启 DSH 前留一次性标记；新进程 ready 后立即请求一次任务盘点，避免还原后的看板/实际状态错位拖到下一个03点。
    try {
      const mp = writeRestoreReconcileMarker(job.dataDir, { jobId: job.jobId, snapshotId: job.snapshotId, categories: job.categories, restoredFiles: Number(result.restored?.files) || 0 }, Date.now())
      log('reconcile-after-restore marker ' + mp)
    } catch (e) { log('reconcile-after-restore marker failed: ' + String(e?.message || e)) }
  }
  try {
    await startDsh(job)
    result.restart = { ok: true }
    log('DSH started')
  } catch (e) {
    result.restart = { ok: false, error: String(e?.message || e) }
    log('DSH start failed: ' + result.restart.error)
  }
  result.finishedAt = Date.now()
  try { writeJsonAtomic(restoreResultFile(job.backupDir), result) } catch { /* ignore */ }
  return result
}
