// @vitest-environment happy-dom

import { expect, it } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'

it('walks Vapor list roots linearly and refreshes their order on the next walk', () => {
  const runtime = createDevtoolsRuntime()
  try {
    const host = document.createElement('ul')
    const rows: object[] = []
    const root = { uid: 0, type: {}, vapor: true, block: { __vf: 8, nodes: rows } }
    const app = { _instance: root, vapor: true }
    let reads = 0
    for (let uid = 1; uid <= 64; uid++) {
      const block = host.appendChild(document.createElement('li'))
      const row = { uid, type: {}, parent: root, vapor: true, block }
      rows.push({
        __vf: 16,
        key: uid,
        get nodes() {
          reads++
          return row
        },
      })
    }
    runtime.dispatch({ type: 'app:init', app, version: '3.6.0', vueTypes: {}, time: 1 })
    reads = 0
    const first = runtime.components.snapshot()
    expect(first.nodes).toHaveLength(65)
    expect(reads).toBeLessThan(rows.length * 10)
    host.prepend(host.lastElementChild!)
    const second = runtime.components.snapshot()
    expect(second.nodes[1]!.id).toBe(first.nodes[64]!.id)
  } finally {
    runtime.dispose()
  }
})
