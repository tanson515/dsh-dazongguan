import assert from 'node:assert/strict'
import { meshStatusToTaskStatus, meshResultText, meshFetch } from '../lib/mesh.js'

assert.equal(meshStatusToTaskStatus('queued'), 'todo')
assert.equal(meshStatusToTaskStatus('running'), 'doing')
assert.equal(meshStatusToTaskStatus('done'), 'done')
assert.equal(meshStatusToTaskStatus('error'), 'waiting')
assert.equal(meshStatusToTaskStatus('weird'), 'todo')
assert.equal(meshResultText({ result: 'ok' }), 'ok')
assert.equal(meshResultText({ result: { text: 'OK' } }), 'OK')
assert.equal(meshResultText(null), '')

// 没装/没启动 agent-mesh 时，不能只吐一句 fetch failed；要告诉老板/大总管装哪个插件并检查网关。
const oldMeshUrl = process.env.AGENT_MESH_URL
process.env.AGENT_MESH_URL = 'http://127.0.0.1:1'
try {
  await assert.rejects(() => meshFetch('/agents', { timeoutMs: 3000 }), (error) => {
    assert.equal(error.code, 'MESH_UNAVAILABLE')
    assert.match(error.message, /agent-mesh 网关不可用/)
    assert.match(error.message, /@tanson515\/agent-mesh@0\.2\.1/)
    assert.match(error.message, /安装并启用/)
    assert.match(error.message, /原始错误/)
    return true
  })
} finally {
  if (oldMeshUrl === undefined) delete process.env.AGENT_MESH_URL
  else process.env.AGENT_MESH_URL = oldMeshUrl
}
console.log('mesh checks passed')
