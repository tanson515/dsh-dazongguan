import './isolate-env.mjs'
// DSH 0.3/0.4 工作区兼容回归：0.4 workspace v3 无 Workspace.path（改 environments.mainDirectory + resolveByPath），0.3 回退 ws.path。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createEngine } from '../lib/engine.js'
import { workspacePathOf, resolveWorkspaceByPath, normalizeWorkspacePath, isWorkspaceSessionOwnedError } from '../lib/workspace-compat.js'

let passed = 0
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log('ok -', name) }
  catch (e) { console.error('FAIL -', name, '\n ', e?.stack || e); process.exitCode = 1 }
}

await ok('workspacePathOf: 0.4 reads environments.mainDirectory(defaultEnvironmentId); 0.3 falls back to Workspace.path; missing both is empty', () => {
  const v3ws = { id: 'w3', title: '工作区', defaultEnvironmentId: 'env-3', sessionIds: [] }
  assert.equal(Object.prototype.hasOwnProperty.call(v3ws, 'path'), false)
  const calls = []
  const v3reg = { environments: { mainDirectory(id) { calls.push(id); return 'D:\\DSH Workspace' } }, list() { return [v3ws] } }
  assert.equal(workspacePathOf(v3reg, v3ws), 'D:\\DSH Workspace')
  assert.deepEqual(calls, ['env-3'])
  // 旧夹具/0.3：没有 environments 服务，读 ws.path
  const v2ws = { id: 'w2', title: '旧工作区', path: 'D:\\old-ws', sessionIds: [] }
  assert.equal(workspacePathOf({ list() { return [v2ws] } }, v2ws), 'D:\\old-ws')
  // 0.4 环境缺失抛错时，若对象仍带旧的 path（混合/降级夹具）就回退；没有则返回空串，不抛给业务。
  const throwing = { environments: { mainDirectory() { throw Object.assign(new Error('ENVIRONMENT_UNKNOWN'), { code: 'ENVIRONMENT_UNKNOWN' }) } } }
  assert.equal(workspacePathOf(throwing, { defaultEnvironmentId: 'missing', path: 'D:\\legacy' }), 'D:\\legacy')
  assert.equal(workspacePathOf(throwing, { defaultEnvironmentId: 'missing' }), '')
  assert.equal(workspacePathOf(null, null), '')
  assert.equal(normalizeWorkspacePath('D:\\DSH Workspace\\'), 'd:\\dsh workspace')
})

await ok('resolveWorkspaceByPath: 0.4 prefers async resolveByPath; falls back to list + mainDirectory normalization; 0.3 list path works; ownership error recognized', async () => {
  const v3ws = { id: 'w3', title: '工作区', defaultEnvironmentId: 'env-3', sessionIds: [] }
  const v3ws2 = { id: 'w3b', title: '另一工作区', defaultEnvironmentId: 'env-3b', sessionIds: [] }
  const dirs = { 'env-3': 'D:\\DSH Workspace', 'env-3b': 'D:\\Other' }
  let resolveCalls = 0
  const reg = {
    environments: { mainDirectory(id) { return dirs[id] } },
    async resolveByPath(p) { resolveCalls += 1; return p === 'D:\\DSH Workspace' ? v3ws : undefined },
    list() { return [v3ws, v3ws2] },
  }
  assert.equal(await resolveWorkspaceByPath(reg, 'D:\\DSH Workspace'), v3ws)
  assert.equal(resolveCalls, 1)
  // resolveByPath 未命中/不存在时回退 list + environments.mainDirectory 归一化比较（尾斜杠/大小写）
  const viaFallback = await resolveWorkspaceByPath({ environments: reg.environments, list: reg.list }, 'd:\\other\\')
  assert.equal(viaFallback, v3ws2)
  // 0.3 宿主没有 resolveByPath：list + ws.path
  const v2 = { id: 'w2', title: '旧', path: 'D:\\DSH Workspace\\', sessionIds: [] }
  const oldReg = { list() { return [v2] } }
  assert.equal(await resolveWorkspaceByPath(oldReg, 'd:\\dsh workspace'), v2)
  assert.equal(await resolveWorkspaceByPath(oldReg, 'D:\\None'), null)
  assert.equal(await resolveWorkspaceByPath(null, 'D:\\x'), null)
  assert.equal(isWorkspaceSessionOwnedError(Object.assign(new Error('owned'), { code: 'WORKSPACE_SESSION_OWNED' })), true)
  assert.equal(isWorkspaceSessionOwnedError(Object.assign(new Error('owned'), { name: 'WorkspaceSessionOwnedError' })), true)
  assert.equal(isWorkspaceSessionOwnedError(new Error('other')), false)
  assert.equal(isWorkspaceSessionOwnedError(null), false)
})

await ok('engine owner first-use on a 0.4 registry mock (no Workspace.path): create uses workspaceId, activation/audit path comes from environments.mainDirectory', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-wscompat-'))
  try {
    const st = createStore(path.join(d, 'data'))
    const want = 'D:\\DSH Workspace'
    const ws = { id: 'ws-v3', title: 'DSH 工作区', defaultEnvironmentId: 'env-v3', sessionIds: ['v3-old-session'], async attachSession(id) { this.sessionIds.push(id) } }
    let createdWs = null
    const mainCalls = []
    const wr = {
      environments: { mainDirectory(id) { mainCalls.push(id); if (id !== 'env-v3') throw Object.assign(new Error('ENVIRONMENT_UNKNOWN'), { code: 'ENVIRONMENT_UNKNOWN' }); return want } },
      async resolveByPath(p) { return p === want ? ws : undefined },
      async create(dir, title) { createdWs = { dir, title }; const nw = { id: 'ws-v3-new', title: title || '新', defaultEnvironmentId: 'env-v3-new', sessionIds: [], async attachSession(id) { this.sessionIds.push(id) } }; return nw },
      list() { return [ws] },
      async archiveSession() {},
    }
    const createOpts = []
    let seq = 0
    const sc = {
      async create(opts) { createOpts.push(opts); seq += 1; return { sessionId: 'v3-owner-' + seq } },
      async rename() {}, async prompt() {}, async state() { return { running: false, pendingInput: [], queue: [] } }, async list() { return { items: [] } },
    }
    const ctx = { get(name) { if (name === 'sessionController') return sc; if (name === 'workspaceRegistry') return wr; return undefined } }
    const eng = createEngine({ ctx, store: st })
    const s = st.loadSettings()
    s.enabled = true; s.onboardingDone = true; s.onboardingStage = 'ready'; s.llm = { ...s.llm, enabled: false }
    s.sources = { ...s.sources, session: false }
    s.experience = { ...s.experience, enabled: false, read: false }
    s.channels = { ...s.channels, sessionId: '', newSessionCwd: want }
    st.saveSettings(s)
    const sid = await eng.ensureOwnerSession()
    assert.equal(sid, 'v3-owner-1')
    assert.equal(st.loadSettings().channels.sessionId, 'v3-owner-1')
    assert.deepEqual(createOpts, [{ workspaceId: 'ws-v3' }], '0.4 session.create gets workspaceId only, not a ws.path-derived cwd')
    assert.equal(createdWs, null, 'existing workspace resolved via resolveByPath, not re-created')
    assert.ok(mainCalls.includes('env-v3'))
    const audit = st.loadAudit(80).find((a) => a.type === 'owner_session_created')
    assert.ok(audit, 'owner_session_created audit written')
    assert.equal(audit.workspaceId, 'ws-v3')
    assert.equal(audit.workspace, 'DSH 工作区')
    assert.equal(audit.path, want, 'activation/audit path comes from environments.mainDirectory in 0.4')
    assert.equal(Object.prototype.hasOwnProperty.call(ws, 'path'), false)
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

await ok('engine 0.4 newSessionCwd that is not yet a workspace: creates once via wr.create and audits the path from the new environment (workspace has no .path)', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-wscompat-new-'))
  try {
    const st = createStore(path.join(d, 'data'))
    const workDir = path.join(d, 'NewProj'); fs.mkdirSync(workDir)
    const oldWs = { id: 'ws-old', title: '旧工作区', defaultEnvironmentId: 'env-old', sessionIds: ['s-old'], async attachSession() {} }
    const newWs = { id: 'ws-new', title: 'NewProj', defaultEnvironmentId: 'env-new', sessionIds: [], async attachSession() {} }
    const envDirs = new Map([['env-old', 'D:\\DSH Workspace'], ['env-new', workDir]])
    let createCalls = 0
    const wr = {
      environments: { mainDirectory(id) { const p = envDirs.get(id); if (!p) throw Object.assign(new Error('ENVIRONMENT_UNKNOWN'), { code: 'ENVIRONMENT_UNKNOWN' }); return p } },
      async resolveByPath() { return undefined },
      async create(dir, title) { createCalls += 1; envDirs.set('env-new', dir); return newWs },
      list() { return [oldWs] }, async archiveSession() {},
    }
    const createOpts = []; let seq = 0
    const sc = {
      async create(opts) { createOpts.push(opts); seq += 1; return { sessionId: 'v3-new-' + seq } },
      async rename() {}, async prompt() {}, async state() { return { running: false, pendingInput: [], queue: [] } }, async list() { return { items: [] } },
    }
    const ctx = { get(name) { if (name === 'sessionController') return sc; if (name === 'workspaceRegistry') return wr; return undefined } }
    const eng = createEngine({ ctx, store: st })
    const s = st.loadSettings()
    s.enabled = true; s.onboardingDone = true; s.onboardingStage = 'ready'; s.llm = { ...s.llm, enabled: false }
    s.sources = { ...s.sources, session: false }; s.experience = { ...s.experience, enabled: false, read: false }
    s.channels = { ...s.channels, sessionId: '', newSessionCwd: workDir }
    st.saveSettings(s)
    const sid = await eng.ensureOwnerSession()
    assert.equal(sid, 'v3-new-1')
    assert.equal(createCalls, 1, 'creates a workspace when newSessionCwd points to an unregistered directory')
    assert.deepEqual(createOpts, [{ workspaceId: 'ws-new' }])
    const createdAudit = st.loadAudit(80).find((a) => a.type === 'owner_workspace_created')
    assert.ok(createdAudit)
    assert.equal(createdAudit.workspaceId, 'ws-new')
    assert.equal(createdAudit.path, workDir, 'audit path read from the new workspace environment, not created.path')
    const ownerAudit = st.loadAudit(80).find((a) => a.type === 'owner_session_created')
    assert.equal(ownerAudit.path, workDir)
    assert.equal(Object.prototype.hasOwnProperty.call(newWs, 'path'), false)
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

console.log(`\n${passed} workspace-compat checks passed`)
