import './isolate-env.mjs'
// 随包工具（agent-mesh / dsh-shared-memory）版本决策与运行时安装/更新/回退挂载回归。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  compareSemver, decideToolAction, readProfileToolState, createToolDependencyManager,
} from '../lib/tool-deps.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok -', name) } catch (e) { console.error('FAIL -', name, '\n ', e.message); process.exitCode = 1 }
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-tooldeps-'))
const ownManifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
assert.match(ownManifest.dependencies?.['dsh-shared-memory'] || '', /1\.4\.0/)
assert.match(ownManifest.dependencies?.['@tanson515/agent-mesh'] || '', /0\.2\.2/)
let seq = 0
function makeProfile({ deps = { 'dsh-dazongguan': 'link:D:/dev/dazongguan' }, bundles = ['dsh-dazongguan'], versions = {} } = {}) {
  const dir = path.join(root, 'profile-' + seq++)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: deps, dsh: { profile: { bundles } } }))
  for (const [name, version] of Object.entries(versions)) {
    const d = path.join(dir, 'node_modules', ...name.split('/'))
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, version }))
    fs.writeFileSync(path.join(d, 'index.js'), 'export function apply() {}')
  }
  return dir
}
function fakeCtx(dir) {
  const calls = { plugins: [], disposed: 0 }
  const ctx = {
    profileContext: { dir },
    plugin(mod, cfg) { calls.plugins.push({ mod, cfg }); return { dispose() { calls.disposed += 1 } } },
    get(name) { return name === 'pluginManager' ? ctx.pluginManager : undefined },
  }
  return { ctx, calls }
}
const bundled = { mesh: { version: '0.2.2' }, sharedMemory: { version: '1.4.0' } }
const loaders = {
  mesh: async () => ({ name: 'stub-mesh', apply() {} }),
  sharedMemory: async () => ({ name: 'stub-shared-memory', apply() {} }),
}

await ok('semver compare handles release, patch, prerelease and invalid', () => {
  assert.equal(compareSemver('1.4.0', '1.4.0'), 0)
  assert.equal(compareSemver('1.4.0', '1.3.9'), 1)
  assert.equal(compareSemver('0.2.2', '0.2.10'), -1)
  assert.equal(compareSemver('1.4.0-beta.2', '1.4.0-beta.1'), 1)
  assert.equal(compareSemver('1.4.0-beta.2', '1.4.0'), -1)
  assert.equal(compareSemver('not-a-version', '1.4.0'), null)
})

await ok('decideToolAction: missing installs, lower updates, equal/higher use standalone, disabled unavailable', () => {
  assert.deepEqual(decideToolAction({ installed: false, bundledVersion: '1.4.0' }).action, 'install')
  assert.deepEqual(decideToolAction({ installed: true, enabled: true, installedVersion: '1.3.2', bundledVersion: '1.4.0' }).action, 'update')
  assert.equal(decideToolAction({ installed: true, enabled: true, installedVersion: '1.4.0', bundledVersion: '1.4.0' }).mode, 'current')
  assert.equal(decideToolAction({ installed: true, enabled: true, installedVersion: '1.5.0', bundledVersion: '1.4.0' }).mode, 'keep-newer')
  assert.equal(decideToolAction({ installed: true, enabled: false, installedVersion: '1.3.2', bundledVersion: '1.4.0' }).action, 'disabled')
  assert.equal(decideToolAction({ installed: false, bundledVersion: '' }).action, 'unavailable')
  assert.equal(decideToolAction({ installed: true, enabled: true, installedVersion: '', bundledVersion: '1.4.0' }).mode, 'standalone-unknown-version')
})

await ok('readProfileToolState detects declared/enabled/version and disabled/absent', () => {
  const p1 = makeProfile({ deps: { 'dsh-dazongguan': 'link:x', 'dsh-shared-memory': '^1.4.0' }, bundles: ['dsh-dazongguan', 'dsh-shared-memory'], versions: { 'dsh-shared-memory': '1.4.0' } })
  const s1 = readProfileToolState(p1, 'dsh-shared-memory')
  assert.equal(s1.known, true); assert.equal(s1.installed, true); assert.equal(s1.enabled, true); assert.equal(s1.version, '1.4.0')
  const p2 = makeProfile({ deps: { 'dsh-dazongguan': 'link:x', 'dsh-shared-memory': '1.3.2' }, bundles: ['dsh-dazongguan'], versions: { 'dsh-shared-memory': '1.3.2' } })
  assert.equal(readProfileToolState(p2, 'dsh-shared-memory').enabled, false)
  const p3 = makeProfile({})
  assert.equal(readProfileToolState(p3, 'dsh-shared-memory').installed, false)
  assert.equal(readProfileToolState(path.join(root, 'none'), 'dsh-shared-memory').known, false)
})

await ok('missing tools: installs bundled versions via pluginManager sequentially, does not attach duplicates', async () => {
  const dir = makeProfile({})
  const { ctx, calls } = fakeCtx(dir)
  const installs = []
  let active = 0
  const pm = {
    async installBundle(spec, opts) {
      active += 1
      assert.equal(active, 1, 'tool installs must be sequential')
      installs.push({ spec, opts })
      await new Promise((r) => setTimeout(r, 5))
      active -= 1
      return { changed: true, application: 'applied' }
    },
    async updateBundle() { throw new Error('should not update') },
  }
  ctx.pluginManager = pm
  const mgr = createToolDependencyManager({ ctx, store: { appendAudit() {} }, profileDir: dir, bundled, loaders })
  await mgr.start()
  assert.deepEqual(installs.map((x) => x.spec), ['@tanson515/agent-mesh@0.2.2', 'dsh-shared-memory@1.4.0'])
  assert.ok(installs.every((x) => x.opts.saveExact === true))
  assert.equal(calls.plugins.length, 0)
  assert.equal(mgr.status().mesh.available, true)
  assert.equal(mgr.status().mesh.mode, 'installed-standalone')
  assert.equal(mgr.status().sharedMemory.available, true)
  assert.equal(mgr.status().sharedMemory.mode, 'installed-standalone')
  mgr.dispose()
})

await ok('install failure / restart-required falls back to bundled child attach and cleans up', async () => {
  const dir = makeProfile({})
  const { ctx, calls } = fakeCtx(dir)
  ctx.pluginManager = { async installBundle() { throw new Error('offline') }, async updateBundle() {} }
  const mgr = createToolDependencyManager({ ctx, store: { appendAudit() {} }, profileDir: dir, bundled, loaders })
  await mgr.start()
  assert.equal(calls.plugins.length, 2)
  assert.equal(mgr.status().mesh.available, true)
  assert.equal(mgr.status().mesh.mode, 'bundled-fallback')
  assert.equal(mgr.status().sharedMemory.mode, 'bundled-fallback')
  mgr.dispose()
  assert.equal(calls.disposed, 2)
})

await ok('lower installed versions update to bundled; higher/equal stay untouched', async () => {
  // lower -> update both
  {
    const dir = makeProfile({
      deps: { 'dsh-dazongguan': 'link:x', '@tanson515/agent-mesh': '0.2.1', 'dsh-shared-memory': '1.3.2' },
      bundles: ['dsh-dazongguan', '@tanson515/agent-mesh', 'dsh-shared-memory'],
      versions: { '@tanson515/agent-mesh': '0.2.1', 'dsh-shared-memory': '1.3.2' },
    })
    const { ctx, calls } = fakeCtx(dir)
    const updates = []
    ctx.pluginManager = {
      async updateBundle(name, version) { updates.push([name, version]); return { from: '', to: version, step: 'install', result: { changed: true, application: 'applied' } } },
      async installBundle() { throw new Error('should not install') },
    }
    const mgr = createToolDependencyManager({ ctx, store: { appendAudit() {} }, profileDir: dir, bundled, loaders })
    await mgr.start()
    assert.deepEqual(updates, [['@tanson515/agent-mesh', '0.2.2'], ['dsh-shared-memory', '1.4.0']])
    assert.equal(calls.plugins.length, 0)
    assert.equal(mgr.status().mesh.mode, 'updated-standalone')
    assert.equal(mgr.status().sharedMemory.installedVersion, '1.4.0')
  }
  // higher -> no action
  {
    const dir = makeProfile({
      deps: { 'dsh-dazongguan': 'link:x', '@tanson515/agent-mesh': '0.3.0', 'dsh-shared-memory': '1.5.0' },
      bundles: ['dsh-dazongguan', '@tanson515/agent-mesh', 'dsh-shared-memory'],
      versions: { '@tanson515/agent-mesh': '0.3.0', 'dsh-shared-memory': '1.5.0' },
    })
    const { ctx, calls } = fakeCtx(dir)
    let callsPM = 0
    ctx.pluginManager = { async updateBundle() { callsPM += 1; throw new Error('must not update newer') }, async installBundle() { callsPM += 1; throw new Error('must not install newer') } }
    const mgr = createToolDependencyManager({ ctx, store: { appendAudit() {} }, profileDir: dir, bundled, loaders })
    await mgr.start()
    assert.equal(callsPM, 0); assert.equal(calls.plugins.length, 0)
    assert.equal(mgr.status().mesh.available, true); assert.equal(mgr.status().mesh.mode, 'keep-newer')
    assert.equal(mgr.status().sharedMemory.mode, 'keep-newer')
  }
  // equal -> current
  {
    const dir = makeProfile({
      deps: { 'dsh-dazongguan': 'link:x', '@tanson515/agent-mesh': '0.2.2', 'dsh-shared-memory': '1.4.0' },
      bundles: ['dsh-dazongguan', '@tanson515/agent-mesh', 'dsh-shared-memory'],
      versions: { '@tanson515/agent-mesh': '0.2.2', 'dsh-shared-memory': '1.4.0' },
    })
    const { ctx, calls } = fakeCtx(dir)
    ctx.pluginManager = { async updateBundle() { throw new Error('no') }, async installBundle() { throw new Error('no') } }
    const mgr = createToolDependencyManager({ ctx, store: { appendAudit() {} }, profileDir: dir, bundled, loaders })
    await mgr.start()
    assert.equal(mgr.status().mesh.mode, 'current'); assert.equal(mgr.status().sharedMemory.mode, 'current'); assert.equal(calls.plugins.length, 0)
  }
})

await ok('disabled standalone is respected as unavailable (no auto-enable/install/attach)', async () => {
  const dir = makeProfile({
    deps: { 'dsh-dazongguan': 'link:x', 'dsh-shared-memory': '1.3.2', '@tanson515/agent-mesh': '0.2.2' },
    bundles: ['dsh-dazongguan', '@tanson515/agent-mesh'],
    versions: { 'dsh-shared-memory': '1.3.2', '@tanson515/agent-mesh': '0.2.2' },
  })
  const { ctx, calls } = fakeCtx(dir)
  let pmCalls = 0
  ctx.pluginManager = { async updateBundle() { pmCalls += 1; return {} }, async installBundle() { pmCalls += 1; return {} } }
  const mgr = createToolDependencyManager({ ctx, store: { appendAudit() {} }, profileDir: dir, bundled, loaders })
  await mgr.start()
  assert.equal(mgr.status().sharedMemory.available, false)
  assert.equal(mgr.status().sharedMemory.state, 'disabled')
  assert.equal(mgr.status().sharedMemory.mode, 'standalone-disabled')
  assert.equal(mgr.status().mesh.available, true)
  assert.equal(calls.plugins.length, 0)
  assert.equal(pmCalls, 0)
})

await ok('update failure keeps old standalone version, does not attach duplicate; unknown profile unavailable', async () => {
  const dir = makeProfile({
    deps: { 'dsh-dazongguan': 'link:x', '@tanson515/agent-mesh': '0.2.1', 'dsh-shared-memory': '1.3.2' },
    bundles: ['dsh-dazongguan', '@tanson515/agent-mesh', 'dsh-shared-memory'],
    versions: { '@tanson515/agent-mesh': '0.2.1', 'dsh-shared-memory': '1.3.2' },
  })
  const { ctx, calls } = fakeCtx(dir)
  ctx.pluginManager = { async updateBundle(name) { return { from: '', to: '', step: 'install', result: { changed: false, application: 'failed', error: { code: 'network' } } } } }
  const mgr = createToolDependencyManager({ ctx, store: { appendAudit() {} }, profileDir: dir, bundled, loaders })
  await mgr.start()
  assert.equal(calls.plugins.length, 0)
  assert.equal(mgr.status().mesh.available, true)
  assert.equal(mgr.status().mesh.mode, 'standalone-update-failed')
  assert.equal(mgr.status().mesh.installedVersion, '0.2.1')
  const unknown = createToolDependencyManager({ ctx: fakeCtx(path.join(root, 'missing')).ctx, store: { appendAudit() {} }, profileDir: path.join(root, 'missing'), bundled, loaders })
  await unknown.start()
  assert.equal(unknown.status().mesh.available, false)
  assert.equal(unknown.status().mesh.mode, 'profile-unknown')
})

console.log(`${passed} tool-deps checks passed`)
fs.rmSync(root, { recursive: true, force: true })
