import './isolate-env.mjs'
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
assert.deepEqual(mod.inject, ['slots', 'sessions'])

const registered = []
mod.apply({
  get: () => undefined,
  slots: {
    inject: (_slot, cb) => cb(),
    register: (opts, comp) => { registered.push({ opts, comp }); return () => {} },
  },
})
assert.equal(registered.length, 4)
const byName = Object.fromEntries(registered.map((r) => [r.opts.name, r]))
assert.equal(byName['plugins.bundle.config'].opts.key, 'dsh-dazongguan')
assert.equal(byName['main'].opts.key, 'dazongguan')
assert.equal(byName['sidebar.panellist'].opts.id, 'dazongguan')
assert.equal(byName['sidebar.panellist'].opts.order, 30)
assert.equal(byName['sidebar.panellist'].opts.label(), '大总管')
assert.equal(typeof byName['sidebar.panellist'].comp, 'function')
assert.equal(byName['sidebar.panellist'].comp({ size: 18 })[0], 'svg')
assert.equal(byName['conversation.chat.markdown.fence'].opts.key, 'dzg-card')
assert.equal(byName['conversation.chat.markdown.fence'].opts.id, 'dazongguan/card')
assert.equal(typeof byName['conversation.chat.markdown.fence'].comp, 'function')
console.log('client smoke ok')
