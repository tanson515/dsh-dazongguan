import assert from 'node:assert/strict'
import { meshStatusToTaskStatus, meshResultText } from '../lib/mesh.js'

assert.equal(meshStatusToTaskStatus('queued'), 'todo')
assert.equal(meshStatusToTaskStatus('running'), 'doing')
assert.equal(meshStatusToTaskStatus('done'), 'done')
assert.equal(meshStatusToTaskStatus('error'), 'waiting')
assert.equal(meshStatusToTaskStatus('weird'), 'todo')
assert.equal(meshResultText({ result: 'ok' }), 'ok')
assert.equal(meshResultText({ result: { text: 'OK' } }), 'OK')
assert.equal(meshResultText(null), '')
console.log('mesh checks passed')
