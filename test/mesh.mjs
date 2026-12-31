import './isolate-env.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  meshStatusToTaskStatus, meshResultText, meshFetch,
  profileUsesStandaloneAgentMesh, attachBundledAgentMesh,
} from '../lib/mesh.js'

assert.equal(meshStatusToTaskStatus('queued'), 'todo')
assert.equal(meshStatusToTaskStatus('running'), 'doing')
assert.equal(meshStatusToTaskStatus('done'), 'done')
assert.equal(meshStatusToTaskStatus('error'), 'waiting')
assert.equal(meshStatusToTaskStatus('cancelled'), 'waiting')
assert.equal(meshStatusToTaskStatus('weird'), 'todo')
assert.equal(meshResultText({ result: 'ok' }), 'ok')
assert.equal(meshResultText({ result: { text: 'OK' } }), 'OK')
assert.equal(meshResultText(null), '')

// 网关没启动时，不能只吐一句 fetch failed；要说明随包依赖及检查办法。
const oldMeshUrl = process.env.AGENT_MESH_URL
process.env.AGENT_MESH_URL = 'http://127.0.0.1:1'
try {
  await assert.rejects(() => meshFetch('/agents', { timeoutMs: 3000 }), (error) => {
    assert.equal(error.code, 'MESH_UNAVAILABLE')
    assert.match(error.message, /agent-mesh 网关不可用/)
    assert.match(error.message, /@tanson515\/agent-mesh@0\.2\.2/)
    assert.match(error.message, /随包依赖/)
    assert.match(error.message, /检查插件管理器/)
    assert.match(error.message, /原始错误/)
    return true
  })
} finally {
  if (oldMeshUrl === undefined) delete process.env.AGENT_MESH_URL
  else process.env.AGENT_MESH_URL = oldMeshUrl
}

// 0.3.0 cancel 的 409/404 需要保留状态码与 JSON 详情，供大总管给出“不可取消/旧网关不支持”的准确说明。
const oldFetchForError = globalThis.fetch
process.env.AGENT_MESH_URL = 'http://127.0.0.1:4317'
globalThis.fetch = async () => new Response(JSON.stringify({ error: 'not_cancellable', status: 'running', message: 'only running headless tasks started as child processes by agent-mesh can be cancelled' }), { status: 409, headers: { 'content-type': 'application/json' } })
try {
  await assert.rejects(() => meshFetch('/tasks/t_x/cancel', { method: 'POST', body: {} }), (error) => {
    assert.equal(error.status, 409)
    assert.equal(error.data?.error, 'not_cancellable')
    assert.match(error.message, /mesh 409: not_cancellable/)
    return true
  })
} finally {
  globalThis.fetch = oldFetchForError
  if (oldMeshUrl === undefined) delete process.env.AGENT_MESH_URL
  else process.env.AGENT_MESH_URL = oldMeshUrl
}

// 随包依赖必须真的写进清单，且可被 Node 解析；动态加载由 attachBundledAgentMesh 负责。
const ownManifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
assert.match(ownManifest.dependencies?.['@tanson515/agent-mesh'] || '', /0\.2\.2/)
const realMesh = await import('@tanson515/agent-mesh')
assert.equal(typeof realMesh.apply, 'function')
assert.ok(Array.isArray(realMesh.inject))

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-mesh-test-'))
let seq = 0
function profileWith(manifest) {
  const dir = path.join(root, 'profile-' + seq++)
  fs.mkdirSync(dir, { recursive: true })
  if (manifest !== undefined) fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest))
  return dir
}
const freshProfile = profileWith({
  dependencies: { 'dsh-dazongguan': 'link:D:/dev/dazongguan' },
  dsh: { profile: { bundles: ['dsh-dazongguan'] } },
})
const standaloneProfile = profileWith({
  dependencies: { 'dsh-dazongguan': 'link:D:/dev/dazongguan', '@tanson515/agent-mesh': '0.2.1' },
  dsh: { profile: { bundles: ['dsh-dazongguan', '@tanson515/agent-mesh'] } },
})
const disabledStandaloneProfile = profileWith({
  dependencies: { 'dsh-dazongguan': 'link:D:/dev/dazongguan', '@tanson515/agent-mesh': '0.2.1' },
  dsh: { profile: { bundles: ['dsh-dazongguan'] } },
})
const optionalStandaloneProfile = profileWith({
  optionalDependencies: { '@tanson515/agent-mesh': '0.2.1' },
  dsh: { profile: { bundles: ['@tanson515/agent-mesh'] } },
})

try {
  assert.equal(profileUsesStandaloneAgentMesh(freshProfile), false)
  assert.equal(profileUsesStandaloneAgentMesh(standaloneProfile), true)
  assert.equal(profileUsesStandaloneAgentMesh(disabledStandaloneProfile), false)
  assert.equal(profileUsesStandaloneAgentMesh(optionalStandaloneProfile), true)
  assert.equal(profileUsesStandaloneAgentMesh(path.join(root, 'missing')), null)

  // 1) 单独安装并启用了 agent-mesh：不加载随包副本，避免两个网关/重复路由。
  let loads = 0
  let pluginCalls = 0
  let disposed = 0
  const stubModule = { name: 'stub-mesh', apply() {} }
  const ctx = (dir) => ({
    profileContext: { dir },
    plugin(mod, config) {
      pluginCalls += 1
      assert.equal(mod, stubModule)
      assert.deepEqual(config, {})
      return { dispose() { disposed += 1 } }
    },
  })
  const skipCleanup = attachBundledAgentMesh(ctx(standaloneProfile), { load: async () => { loads += 1; return stubModule } })
  skipCleanup()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(loads, 0)
  assert.equal(pluginCalls, 0)

  // 2) 全新安装：大总管把自己的依赖作为子插件挂上；卸载大总管时一并释放。
  const freshCtx = ctx(freshProfile)
  const logs = []
  const freshCleanup = attachBundledAgentMesh(freshCtx, {
    load: async () => { loads += 1; return stubModule },
    log: (message) => logs.push(message),
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(loads, 1)
  assert.equal(pluginCalls, 1)
  assert.match(logs.join('\n'), /自动加载随包/)
  freshCleanup()
  assert.equal(disposed, 1)

  // 3) profile 清单读不到：不自动加载，避免和未知状态下的独立安装撞网关。
  const unknownLoads = loads
  const unknownCleanup = attachBundledAgentMesh(ctx(path.join(root, 'missing')), { load: async () => { loads += 1; return stubModule } })
  unknownCleanup()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(loads, unknownLoads)

  // 4) 还没加载完大总管就被卸载：不得再挂子插件；加载失败要记审计、不抛到宿主。
  let resolveLoad
  const pending = new Promise((resolve) => { resolveLoad = resolve })
  const pendingCleanup = attachBundledAgentMesh(ctx(disabledStandaloneProfile), { load: () => pending })
  pendingCleanup()
  resolveLoad(stubModule)
  await pending
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(pluginCalls, 1)

  let audited
  await new Promise((resolve) => {
    attachBundledAgentMesh(ctx(freshProfile), {
      load: async () => { throw new Error('模拟依赖文件损坏') },
      log: () => {},
      audit: (type, error) => { audited = { type, error }; resolve() },
    })
  })
  assert.equal(audited?.type, 'mesh_autoload_error')
  assert.match(audited?.error || '', /模拟依赖文件损坏/)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
console.log('mesh checks passed')
