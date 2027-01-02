import './isolate-env.mjs'
// N12：Agent 核心数据备份 — 默认关闭、首次全量、增量、不删旧备份、按类别恢复、只读损坏校验与重启助手。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createBackupService, nextDailyAt, sanitizeBackupSettings, runRestoreWorkerProcess, resolveBackupInventory, BACKUP_CATEGORIES, backupSnapshotSizeLabel } from '../lib/backup.js'
import { defaultSettings, sanitizeSettings } from '../lib/store.js'

let passed = 0
async function ok(name, fn) { try { await fn(); passed += 1; console.log('ok -', name) } catch (e) { console.error('FAIL -', name, '\n ', e.stack || e); process.exitCode = 1 } }
const put = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text) }
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-backup-'))
const home = path.join(root, 'home')
const dshHome = path.join(home, '.dsh')
const dataDir = path.join(dshHome, 'dazongguan')
const ocRoot = path.join(home, '.local', 'share', 'opencode')
const ocConfig = path.join(home, '.config', 'opencode')
const localAppData = path.join(home, 'AppData', 'Local')
const hermesRoot = path.join(localAppData, 'hermes')
const backupDir = path.join(root, 'backups')
const pluginDir = path.join(root, 'local-plugins', 'demo-plugin')
// DZG_HERMES_MIGRATED_DB 指向不存在的测试路径：默认走旧 LOCALAPPDATA 兼容分支，同时避免探测真实 D:/hermes。
const env = { DSH_HOME: dshHome, LOCALAPPDATA: localAppData, XDG_CONFIG_HOME: path.join(home, '.config'), DZG_HERMES_MIGRATED_DB: path.join(root, 'no-migrated-hermes', 'state.db') }
const makeDb = (file, rows) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    db.exec('create table if not exists notes (body text not null)')
    for (const row of rows) db.prepare('insert into notes(body) values (?)').run(row)
  } finally { db.close() }
}
const rowsOf = (file) => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare('select body from notes order by rowid').all().map((r) => r.body) } finally { db.close() } }
const countObjectFiles = () => {
  let n = 0
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(path.join(d, e.name)); else n += 1 } }
  if (fs.existsSync(path.join(backupDir, 'objects'))) walk(path.join(backupDir, 'objects'))
  return n
}

put(path.join(dshHome, 'sessions', 'ws', 's1', 'session.v4.jsonl'), '{"type":"session"}\n')
put(path.join(dshHome, 'skills', 'demo', 'SKILL.md'), 'skill-original')
put(path.join(dshHome, '.credentials.yaml'), 'token: SECRET_NEVER_LOGGED\n')
put(path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'), '[]')
put(path.join(dshHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'desktop-profile', dependencies: { '@local/demo-plugin': 'link:' + pluginDir.replace(/\\/g, '/') } }))
put(path.join(dshHome, 'profiles', 'desktop', 'node_modules', 'pkg', 'index.js'), 'excluded-dependency')
put(path.join(pluginDir, 'index.js'), 'plugin-original')
put(path.join(pluginDir, 'data', 'usage.json'), '{"runs":1}')
put(path.join(pluginDir, '.git', 'config'), 'excluded-git')
put(path.join(pluginDir, 'node_modules', 'dep', 'index.js'), 'excluded-plugin-dependency')
put(path.join(dshHome, 'dsh-runtimes', 'runtime.bin'), 'excluded-runtime')
put(path.join(dshHome, 'logs', 'old.log'), 'excluded-log')
put(path.join(dshHome, 'dsh-ops', 'shells', 'bin.txt'), 'excluded-shells')
put(path.join(dshHome, 'dsh-market', 'db.bin'), 'excluded-market')
put(path.join(dshHome, 'cache', 'big.bin'), 'excluded-cache')
put(path.join(dshHome, 'dsh-windows-mcp', 'tool.bin'), 'excluded-toolchain')
put(path.join(dataDir, 'settings.json'), JSON.stringify({ enabled: true, backup: { enabled: true, dir: backupDir, dailyAt: '03:00' } }))
put(path.join(dataDir, 'tasks.json'), '[]')
put(path.join(home, '.mnemon', 'documents', 'active', 'cred.md'), 'mnemon-secret')
put(path.join(home, '.mnemon', 'skills', 's.md'), 'mnemon-skill')
put(path.join(ocRoot, 'snapshot', 'abc', 'blob1'), 'snapshot-original')
put(path.join(ocRoot, 'shell', 'history.txt'), 'shell-history')
put(path.join(ocRoot, 'log', 'old.log'), 'excluded-opencode-log')
put(path.join(ocConfig, 'opencode.json'), '{"model":"test"}')
makeDb(path.join(ocRoot, 'opencode.db'), ['oc-one'])
put(path.join(hermesRoot, 'attachments', 'a.txt'), 'hermes-attachment')
put(path.join(hermesRoot, 'auth.json'), '{"token":"HERMES_AUTH_SECRET"}')
put(path.join(hermesRoot, 'skills', 'h.md'), 'hermes-skill')
put(path.join(hermesRoot, 'tools', 'tool.bin'), 'excluded-hermes-tools')
put(path.join(hermesRoot, 'hermes-agent', 'code.py'), 'excluded-hermes-agent')
put(path.join(hermesRoot, 'installs', 'payload.bin'), 'excluded-installs')
put(path.join(hermesRoot, 'cache', 'c.bin'), 'excluded-hermes-cache')
put(path.join(hermesRoot, 'logs', 'x.log'), 'excluded-hermes-logs')
put(path.join(hermesRoot, 'runtime', 'rt.bin'), 'excluded-hermes-runtime')
put(path.join(hermesRoot, 'models_dev_cache.json'), 'excluded-models-cache')
makeDb(path.join(hermesRoot, 'state.db'), ['hermes-one'])

let settings = { backup: { enabled: false, dir: backupDir, dailyAt: '03:00' } }
const audits = []
const store = { dataDir, loadSettings: () => settings, appendAudit: (a) => audits.push(a) }
let launched = null
const svc = createBackupService({
  store, home, env, dataDir, secure: false, autoRestartSupported: true,
  audit: (a) => audits.push(a),
  launchRestoreWorker: (jobPath, job) => { launched = { jobPath, job }; return true },
})

try {
  await ok('backup settings default off and sanitize path/time', async () => {
    assert.equal(defaultSettings().backup.enabled, false)
    assert.equal(sanitizeSettings({}).backup.enabled, false)
    const a = sanitizeSettings({ backup: { enabled: true, dir: relativeDirForTest(), dailyAt: '25:00' } }).backup
    assert.equal(a.enabled, true)
    assert.equal(a.dailyAt, '03:00')
    assert.ok(path.isAbsolute(a.dir))
    const b = sanitizeBackupSettings({ enabled: false, dir: 'relative', dailyAt: '04:30' })
    assert.equal(b.dailyAt, '04:30')
    assert.ok(path.isAbsolute(b.dir))
    const now = new Date(2026, 11, 25, 10, 0, 0).getTime()
    assert.equal(nextDailyAt(now, '03:00'), new Date(2026, 11, 26, 3, 0, 0).getTime())
    assert.equal(nextDailyAt(new Date(2026, 11, 25, 1, 0, 0).getTime(), '03:00'), new Date(2026, 11, 25, 3, 0, 0).getTime())
  })

  await ok('default off does nothing before enable and full backup captures core data but excludes runtime/cache', async () => {
    const st0 = svc.tick(settings, Date.now())
    assert.equal(st0.started, false)
    assert.equal(st0.disabled, true)
    assert.equal(fs.existsSync(backupDir), false)
    assert.equal(svc.getStatus(settings).totalSnapshots, 0)
    settings = { backup: { enabled: true, dir: backupDir, dailyAt: '03:00' } }
    const first = await svc.runNow('enable', { settings, force: true })
    assert.equal(first.ok, true)
    assert.equal(first.snapshot.type, 'full')
    const keys = new Set(first.manifest.files.map((f) => `${f.cat}:${f.root}:${f.rel}`))
    for (const k of [
      'dazongguan:data:settings.json', 'dazongguan:data:tasks.json',
      'dsh:dsh:sessions/ws/s1/session.v4.jsonl', 'dsh:dsh:skills/demo/SKILL.md', 'dsh:dsh:.credentials.yaml', 'dsh:dsh:profiles/desktop/cordis.patch.yml',
      'opencode:oc-data:snapshot/abc/blob1', 'opencode:oc-data:opencode.db', 'opencode:oc-config:opencode.json',
      'hermes:hermes:state.db', 'hermes:hermes:attachments/a.txt', 'hermes:hermes:auth.json', 'hermes:hermes:skills/h.md',
      'mnemon:mnemon:documents/active/cred.md', 'mnemon:mnemon:skills/s.md',
    ]) assert.ok(keys.has(k), 'missing ' + k)
    for (const k of [
      'dsh:dsh:profiles/desktop/node_modules/pkg/index.js', 'dsh:dsh:dsh-runtimes/runtime.bin', 'dsh:dsh:logs/old.log', 'dsh:dsh:dsh-ops/shells/bin.txt',
      'dsh:dsh:dsh-market/db.bin', 'dsh:dsh:cache/big.bin', 'dsh:dsh:dsh-windows-mcp/tool.bin',
      'opencode:oc-data:log/old.log', 'hermes:hermes:tools/tool.bin', 'hermes:hermes:hermes-agent/code.py',
      'hermes:hermes:installs/payload.bin', 'hermes:hermes:cache/c.bin', 'hermes:hermes:logs/x.log', 'hermes:hermes:runtime/rt.bin',
    ]) assert.ok(!keys.has(k), 'should exclude ' + k)
    assert.deepEqual(first.manifest.files.filter((f) => f.sqlite).map((f) => f.rel).sort(), ['opencode.db', 'state.db'])
    const linkedPluginFiles = first.manifest.files.filter((f) => f.cat === 'dsh' && f.root.startsWith('link-'))
    assert.ok(linkedPluginFiles.some((f) => f.rel === 'index.js'))
    assert.ok(linkedPluginFiles.some((f) => f.rel === 'data/usage.json'))
    assert.ok(!linkedPluginFiles.some((f) => f.rel.includes('node_modules') || f.rel.startsWith('.git/')))
    assert.ok(first.manifest.roots.some((r) => r.kind === 'custom-plugin' && r.path === pluginDir))
    assert.ok(!JSON.stringify(audits).includes('SECRET_NEVER_LOGGED') && !JSON.stringify(audits).includes('HERMES_AUTH_SECRET') && !JSON.stringify(audits).includes('mnemon-secret'))
    assert.equal(audits.filter((a) => a.type === 'backup_done').length, 1)
    const st = svc.getStatus(settings, Date.now())
    assert.equal(st.totalSnapshots, 1)
    assert.equal(st.lastAttemptOk, true)
    assert.ok(st.objectBytes > 0)
    assert.equal(st.snapshots[0].type, 'full')
    assert.ok(fs.existsSync(path.join(backupDir, 'snapshots', first.snapshot.id + '.json')))
    assert.equal(first.snapshot.newBytes, first.newBytes); assert.equal(first.manifest.newBytes, first.newBytes)
    assert.equal(first.snapshot.newChunks, first.newChunks); assert.equal(first.manifest.newChunks, first.newChunks)
    const firstMeta = JSON.parse(fs.readFileSync(path.join(backupDir, 'snapshots', first.snapshot.id + '.meta.json'), 'utf8'))
    assert.equal(firstMeta.newBytes, first.newBytes); assert.equal(firstMeta.newChunks, first.newChunks)
    assert.ok(backupSnapshotSizeLabel(st.snapshots[0]).includes('本次新增') && backupSnapshotSizeLabel(st.snapshots[0]).includes('可还原总计'))
    assert.ok(backupSnapshotSizeLabel({ totalBytes: 100 }).includes('旧备份摘要未保存本次新增细节'), 'old meta without newBytes must not be mislabeled as an incremental amount')
  })

  let firstId = ''
  await ok('incremental backup stores only changes, keeps old snapshots, omits deleted files; old baseline unchanged', async () => {
    firstId = svc.getStatus(settings).snapshots[0].id
    const beforeBytes = svc.getStatus(settings).objectBytes
    const beforeObjects = countObjectFiles()
    put(path.join(dshHome, 'skills', 'demo', 'SKILL.md'), 'skill-updated')
    put(path.join(ocRoot, 'snapshot', 'abc', 'new-blob'), 'snapshot-new')
    put(path.join(home, '.mnemon', 'documents', 'active', 'new-note.md'), 'new-note')
    put(path.join(home, '.mnemon', 'documents', 'active', 'dup-a.md'), 'identical-new-chunk-' + 'z'.repeat(4096))
    put(path.join(home, '.mnemon', 'documents', 'active', 'dup-b.md'), 'identical-new-chunk-' + 'z'.repeat(4096))
    fs.rmSync(path.join(home, '.mnemon', 'documents', 'active', 'cred.md'))
    makeDb(path.join(hermesRoot, 'state.db'), ['hermes-two'])
    const second = await svc.runNow('scheduled', { settings })
    assert.equal(second.snapshot.type, 'incremental')
    assert.equal(second.manifest.previousId, firstId)
    assert.equal(second.snapshot.newBytes, second.newBytes); assert.equal(second.manifest.newBytes, second.newBytes)
    assert.equal(second.snapshot.newChunks, second.newChunks); assert.equal(second.manifest.newChunks, second.newChunks)
    assert.equal(second.snapshot.previousId, firstId)
    const secondMeta = JSON.parse(fs.readFileSync(path.join(backupDir, 'snapshots', second.snapshot.id + '.meta.json'), 'utf8'))
    assert.equal(secondMeta.newBytes, second.newBytes); assert.equal(secondMeta.newChunks, second.newChunks); assert.equal(secondMeta.previousId, firstId)
    const snapshots = svc.getStatus(settings).snapshots
    assert.equal(snapshots.length, 2)
    const secondSummary = snapshots.find((x) => x.id === second.snapshot.id)
    assert.equal(secondSummary.newBytes, second.newBytes); assert.equal(secondSummary.newChunks, second.newChunks); assert.equal(secondSummary.previousId, firstId)
    assert.ok(backupSnapshotSizeLabel(secondSummary).includes('本次新增') && backupSnapshotSizeLabel(secondSummary).includes('可还原总计'))
    const map = new Map(second.manifest.files.map((f) => [`${f.cat}:${f.root}:${f.rel}`, f]))
    assert.ok(map.has('dsh:dsh:skills/demo/SKILL.md'))
    assert.ok(map.has('mnemon:mnemon:documents/active/new-note.md'))
    assert.ok(!map.has('mnemon:mnemon:documents/active/cred.md'))
    assert.ok(second.newBytes < second.manifest.files.reduce((n, f) => n + f.size, 0), 'incremental should reuse unchanged chunks')
    const afterBytes = svc.getStatus(settings).objectBytes
    const afterObjects = countObjectFiles()
    assert.ok(afterBytes > beforeBytes)
    assert.equal(afterBytes - beforeBytes, second.newBytes, 'incremental only adds its new objects; displayed totalBytes is restorable content total')
    assert.equal(afterObjects - beforeObjects, second.newChunks, 'newChunks counts unique newly stored objects, not per-file duplicate chunk references')
    const old = JSON.parse(fs.readFileSync(path.join(backupDir, 'snapshots', firstId + '.json'), 'utf8'))
    assert.ok(old.files.some((f) => f.rel === 'documents/active/cred.md' && f.cat === 'mnemon'))
    assert.ok(old.files.some((f) => f.rel === 'skills/demo/SKILL.md' && f.cat === 'dsh'))
  })

  await ok('restore by category rolls back only selected category and keeps others', async () => {
    const r = svc.restoreSnapshot(firstId, ['mnemon'])
    assert.ok(r.files >= 2)
    assert.equal(fs.readFileSync(path.join(home, '.mnemon', 'documents', 'active', 'cred.md'), 'utf8'), 'mnemon-secret')
    assert.equal(fs.existsSync(path.join(home, '.mnemon', 'documents', 'active', 'new-note.md')), false)
    assert.equal(fs.readFileSync(path.join(dshHome, 'skills', 'demo', 'SKILL.md'), 'utf8'), 'skill-updated', 'unselected dsh stays current')
    assert.equal(fs.readFileSync(path.join(ocRoot, 'snapshot', 'abc', 'new-blob'), 'utf8'), 'snapshot-new')
  })

  await ok('restore SQLite category returns consistent DB and removes stale WAL/SHM sidecars', async () => {
    put(path.join(hermesRoot, 'state.db-wal'), 'stale-wal')
    put(path.join(hermesRoot, 'state.db-shm'), 'stale-shm')
    const r = svc.restoreSnapshot(firstId, ['hermes'])
    assert.ok(r.files >= 3)
    assert.deepEqual(rowsOf(path.join(hermesRoot, 'state.db')), ['hermes-one'])
    assert.equal(fs.existsSync(path.join(hermesRoot, 'state.db-wal')), false)
    assert.equal(fs.existsSync(path.join(hermesRoot, 'state.db-shm')), false)
    assert.equal(fs.existsSync(path.join(hermesRoot, 'attachments', 'a.txt')), true)
    assert.equal(rowsOf(path.join(ocRoot, 'opencode.db')).includes('oc-one'), true)
  })

  await ok('custom local linked plugin source is included, and DSH category restore brings it back without touching node_modules', async () => {
    put(path.join(pluginDir, 'index.js'), 'plugin-updated')
    put(path.join(pluginDir, 'data', 'new.txt'), 'plugin-new')
    const r = svc.restoreSnapshot(firstId, ['dsh'])
    assert.ok(r.files > 5)
    assert.equal(fs.readFileSync(path.join(pluginDir, 'index.js'), 'utf8'), 'plugin-original')
    assert.equal(fs.readFileSync(path.join(pluginDir, 'data', 'usage.json'), 'utf8'), '{"runs":1}')
    assert.equal(fs.existsSync(path.join(pluginDir, 'data', 'new.txt')), false)
    assert.equal(fs.readFileSync(path.join(pluginDir, 'node_modules', 'dep', 'index.js'), 'utf8'), 'excluded-plugin-dependency')
    assert.equal(fs.readFileSync(path.join(dshHome, 'skills', 'demo', 'SKILL.md'), 'utf8'), 'skill-original')
    assert.equal(fs.readFileSync(path.join(home, '.mnemon', 'documents', 'active', 'cred.md'), 'utf8'), 'mnemon-secret')
  })

  await ok('restore worker: pre-restore safety snapshot, hooks, result file, failure auto rollback', async () => {
    put(path.join(home, '.mnemon', 'documents', 'active', 'cred.md'), 'current-before-restore')
    const req = svc.requestRestore({ snapshotId: firstId, categories: ['mnemon'], settings, now: Date.now() })
    assert.equal(req.ok, true)
    assert.equal(req.scheduled, true)
    assert.ok(launched && fs.existsSync(launched.jobPath))
    const job = JSON.parse(fs.readFileSync(launched.jobPath, 'utf8'))
    assert.deepEqual(job.categories, ['mnemon'])
    const hooksCalled = []
    const res = await runRestoreWorkerProcess(launched.jobPath, {
      waitMs: 0, secure: false,
      stopDsh: async () => { hooksCalled.push('stop') },
      startDsh: async () => { hooksCalled.push('start') },
    })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.deepEqual(hooksCalled, ['stop', 'start'])
    assert.ok(res.safetySnapshotId)
    const reconcileMarker = path.join(dataDir, 'reconcile-after-restore.json')
    assert.ok(fs.existsSync(reconcileMarker), 'successful restore writes one-shot reconcile-after-restore marker')
    const markerAfterOk = JSON.parse(fs.readFileSync(reconcileMarker, 'utf8'))
    assert.equal(markerAfterOk.jobId, job.jobId); assert.equal(markerAfterOk.snapshotId, firstId); assert.equal(markerAfterOk.consumedAt, undefined)
    assert.equal(fs.readFileSync(path.join(home, '.mnemon', 'documents', 'active', 'cred.md'), 'utf8'), 'mnemon-secret')
    assert.ok(fs.existsSync(path.join(backupDir, 'restore-result.json')))
    assert.equal(svc.getStatus(settings).snapshots.length >= 3, true)
    // 模拟应用阶段出错：安全快照回滚后应保持现网不变，结果文件记录失败和回滚成功。
    put(path.join(home, '.mnemon', 'documents', 'active', 'cred.md'), 'current-good')
    launched = null
    svc.requestRestore({ snapshotId: firstId, categories: ['mnemon'], settings, now: Date.now() + 1 })
    const failed = await runRestoreWorkerProcess(launched.jobPath, {
      waitMs: 0, secure: false,
      stopDsh: async () => {}, startDsh: async () => {},
      applyRestore: () => { throw new Error('模拟写回失败') },
    })
    assert.equal(failed.ok, false)
    assert.match(failed.error, /模拟写回失败/)
    assert.equal(failed.rollback && failed.rollback.ok, true, JSON.stringify(failed.rollback))
    assert.equal(fs.readFileSync(path.join(home, '.mnemon', 'documents', 'active', 'cred.md'), 'utf8'), 'current-good')
    const saved = JSON.parse(fs.readFileSync(path.join(backupDir, 'restore-result.json'), 'utf8'))
    assert.equal(saved.ok, false)
    assert.equal(saved.rollback.ok, true)
    assert.equal(JSON.parse(fs.readFileSync(reconcileMarker, 'utf8')).jobId, job.jobId, 'failed restore must not overwrite the marker from last successful restore')
  })

  await ok('Hermes backup/restore follows migrated D:/hermes-style path (state.db + SOUL.md) with legacy fallback and worker env propagation', async () => {
    const migratedRoot = path.join(root, 'hermes-migrated')
    const legacyRoot = path.join(localAppData, 'hermes')
    put(path.join(migratedRoot, 'attachments', 'm.txt'), 'migrated-attachment')
    put(path.join(migratedRoot, 'SOUL.md'), 'migrated-soul')
    put(path.join(migratedRoot, 'tools', 'skip.bin'), 'excluded-migrated-tools')
    makeDb(path.join(migratedRoot, 'state.db'), ['migrated-one'])
    // 旧路径兼容：默认 env 的迁移位置不存在、旧 LOCALAPPDATA/hermes/state.db 存在 → 备份旧根。
    const invLegacy = resolveBackupInventory({ home, env, dataDir })
    assert.equal(path.resolve(invLegacy.find((c) => c.id === 'hermes').roots[0].path), path.resolve(legacyRoot))
    const envMigrated = { ...env, DZG_HERMES_MIGRATED_DB: path.join(migratedRoot, 'state.db') }
    const invMigrated = resolveBackupInventory({ home, env: envMigrated, dataDir })
    assert.equal(path.resolve(invMigrated.find((c) => c.id === 'hermes').roots[0].path), path.resolve(migratedRoot))

    const backupDirMig = path.join(root, 'backups-hermes-migrated')
    const settingsMig = { backup: { enabled: true, dir: backupDirMig, dailyAt: '03:00' } }
    const svcMig = createBackupService({
      store, home, env: envMigrated, dataDir, secure: false, autoRestartSupported: true,
      audit: (a) => audits.push(a),
      launchRestoreWorker: (jobPath, job) => { launched = { jobPath, job }; return true },
    })
    const migBackup = await svcMig.runNow('enable', { settings: settingsMig, force: true })
    assert.equal(migBackup.ok, true)
    const migKeys = new Set(migBackup.manifest.files.map((f) => `${f.cat}:${f.root}:${f.rel}`))
    assert.ok(migKeys.has('hermes:hermes:state.db'), 'migrated state.db must be backed up')
    assert.ok(migKeys.has('hermes:hermes:SOUL.md'), 'migrated SOUL.md must be backed up')
    assert.ok(migKeys.has('hermes:hermes:attachments/m.txt'))
    assert.ok(!migKeys.has('hermes:hermes:attachments/a.txt'), 'legacy-only file must not come from old root when migrated exists')
    assert.ok(!migKeys.has('hermes:hermes:tools/skip.bin'))
    const migRootEntry = migBackup.manifest.roots.find((r) => r.cat === 'hermes' && r.kind === 'hermes')
    assert.equal(path.resolve(migRootEntry.path), path.resolve(migratedRoot))
    assert.equal(migBackup.manifest.files.filter((f) => f.cat === 'hermes' && f.sqlite).map((f) => f.rel).sort().includes('state.db'), true)

    // 改动现网并新增文件，经还原助手（携带 job.env.DZG_HERMES_DB）恢复到迁移后的根目录。
    makeDb(path.join(migratedRoot, 'state.db'), ['migrated-two'])
    put(path.join(migratedRoot, 'SOUL.md'), 'changed-soul')
    put(path.join(migratedRoot, 'new-after-backup.txt'), 'new-after')
    launched = null
    const req = svcMig.requestRestore({ snapshotId: migBackup.snapshot.id, categories: ['hermes'], settings: settingsMig, now: Date.now() })
    assert.equal(req.ok, true)
    assert.ok(launched && fs.existsSync(launched.jobPath))
    const jobMig = JSON.parse(fs.readFileSync(launched.jobPath, 'utf8'))
    assert.equal(path.resolve(jobMig.env.DZG_HERMES_DB), path.resolve(path.join(migratedRoot, 'state.db')))
    const restoredMig = await runRestoreWorkerProcess(launched.jobPath, {
      waitMs: 0, secure: false,
      stopDsh: async () => {}, startDsh: async () => {},
    })
    assert.equal(restoredMig.ok, true, JSON.stringify(restoredMig))
    assert.deepEqual(rowsOf(path.join(migratedRoot, 'state.db')), ['migrated-one'])
    assert.equal(fs.readFileSync(path.join(migratedRoot, 'SOUL.md'), 'utf8'), 'migrated-soul')
    assert.equal(fs.existsSync(path.join(migratedRoot, 'new-after-backup.txt')), false)
    assert.deepEqual(rowsOf(path.join(legacyRoot, 'state.db')), ['hermes-one'], 'legacy Hermes root must stay untouched when migrated path is active')
    assert.equal(fs.readFileSync(path.join(legacyRoot, 'attachments', 'a.txt'), 'utf8'), 'hermes-attachment')
  })

  await ok('schedule: first launch is due, next run waits until configured daily time after latest success', async () => {
    const latest = svc.getStatus(settings).snapshots[0]
    const due = nextDailyAt(latest.createdAt, '03:00')
    const s1 = svc.scheduleState(settings, latest.createdAt + 1000)
    assert.equal(s1.due, false)
    assert.equal(s1.nextDueAt, due)
    assert.equal(svc.scheduleState(settings, due).due, true)
    assert.equal(svc.scheduleState({ backup: { enabled: false, dir: backupDir, dailyAt: '03:00' } }, due).enabled, false)
    const kicked = svc.kick(settings, due)
    assert.equal(kicked.started, true)
    const done = await kicked.promise
    assert.equal(done.ok, true)
    assert.equal(done.snapshot.type, 'incremental')
    assert.equal(svc.getStatus(settings, Date.now()).running, false)
  })

  await ok('restore request refuses unsupported auto-restart and invalid categories before launching', async () => {
    const noAuto = createBackupService({ store, home, env, dataDir, secure: false, autoRestartSupported: false })
    assert.throws(() => noAuto.requestRestore({ snapshotId: firstId, categories: ['mnemon'], settings }), /不支持自动结束/)
    assert.throws(() => svc.requestRestore({ snapshotId: firstId, categories: ['all'], settings }), /未知的还原类别/)
    assert.throws(() => svc.requestRestore({ snapshotId: firstId, categories: [], settings }), /至少勾选/)
  })
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}

function relativeDirForTest() { return path.relative(process.cwd(), path.join(root, 'relative-backup')) || '.' }

console.log(`\n${passed} backup checks passed`)
