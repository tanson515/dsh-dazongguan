// Loads client.js in Node with a fake module loader + fake React to make sure
// the factory/apply path is sound before the browser ever sees it.
import assert from 'node:assert/strict'

let loaded = null
globalThis.window = { __ModuleLoader__: { load(def) { loaded = def } } }
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })

await import('../client.js')
assert.ok(loaded, 'module loader received a definition')
assert.equal(loaded.id, 'dsh-dazongguan')
assert.equal(typeof loaded.factory, 'function')

const fakeReact = {
  createElement: (...args) => args,
  useState: (v) => [v, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
}
const mod = loaded.factory((name) => {
  assert.equal(name, 'react')
  return fakeReact
})
assert.ok(mod && typeof mod.apply === 'function')
assert.deepEqual(mod.inject, ['slots'])

const registered = []
mod.apply({
  get: () => undefined,
  slots: {
    inject: (_slot, cb) => cb(),
    register: (opts, comp) => { registered.push({ opts, comp }); return () => {} },
  },
})
assert.equal(registered.length, 1)
assert.equal(registered[0].opts.name, 'plugins.bundle.config')
assert.equal(registered[0].opts.key, 'dsh-dazongguan')
assert.equal(typeof registered[0].comp, 'function')
console.log('client smoke ok')
