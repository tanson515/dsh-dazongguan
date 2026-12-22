// Sync integration test: start the self-hosted sync server on a test port and
// sync two independent stores (device A → device B).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createStore, sanitizeTrigger } from '../lib/store.js'
import { createSync } from '../lib/sync.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-sync-'))
const port = 18787
const server = spawn(process.execPath, [path.join(root, 'scripts', 'sync-server.mjs')], {
  env: { ...process.env, DAZONGGUAN_SYNC_PORT: String(port), DAZONGGUAN_SYNC_DATA: data, DAZONGGUAN_SYNC_USERS: JSON.stringify({ alice: 'tok-alice' }) },
  stdio: 'ignore',
})
await new Promise((r) => setTimeout(r, 700))

try {
  const dirA = path.join(data, 'A'); const dirB = path.join(data, 'B')
  const A = createStore(dirA); const B = createStore(dirB)
  A.upsertTask({ id: 'task-a1', title: '从设备 A 来的任务', status: 'todo' })
  const list = A.loadTriggers()
  list.push(sanitizeTrigger({ id: 'T-remote-1', name: '设备 A 的自定义 watch', kind: 'watch', params: { keywords: ['AI'] }, action: 'A0', level: 'L1', enabled: true, builtin: false }))
  A.saveTriggers(list)
  A.saveProfile({ interests: ['AI'], topics: ['设备A'], habits: [], feedback: {} })

  for (const s of [A, B]) { const st = s.loadSettings(); st.sync = { enabled: true, url: `http://127.0.0.1:${port}`, token: 'tok-alice', user: 'alice', intervalMinutes: 5 }; s.saveSettings(st) }

  const syncA = createSync({ store: A })
  const syncB = createSync({ store: B })
  const r1 = await syncA.syncNow(A.loadSettings())
  assert.equal(r1.ok, true)
  const r2 = await syncB.syncNow(B.loadSettings())
  assert.equal(r2.ok, true)
  assert.ok(B.loadTasks().some((t) => t.id === 'task-a1'), 'task synced to B')
  assert.ok(B.loadTriggers().some((t) => t.id === 'T-remote-1'), 'trigger synced to B')
  assert.ok(B.loadProfile().interests.includes('AI'), 'profile synced to B')

  // Unauthorized token must fail.
  const bad = B.loadSettings(); bad.sync.token = 'wrong'; B.saveSettings(bad)
  let failed = false
  try { await createSync({ store: B }).syncNow(B.loadSettings()) } catch { failed = true }
  assert.equal(failed, true, 'bad token rejected')
  console.log('sync ok: task+trigger+profile synced; bad token rejected')
} finally {
  server.kill()
  await new Promise((r) => setTimeout(r, 300))
  fs.rmSync(data, { recursive: true, force: true })
}
