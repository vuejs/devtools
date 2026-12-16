// @vitest-environment happy-dom

import { expect, it, vi } from 'vitest'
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

it.each(['plain', 'visitor', 'unmount'])('slices the first large Vapor page (%s)', async (mode) => {
  const rt = createDevtoolsRuntime()
  const block = document.createElement('div')
  const root = { uid: 0, type: {}, vapor: true, block }
  const app = { _instance: root, vapor: true }
  const appId = 'app:0'
  const componentId = 'app:0:root'
  for (let uid = 1; uid <= 10000; uid++)
    rt.registry.trackVaporChild({
      uid,
      type: {},
      vapor: true,
      parent: root,
      block: block.appendChild(document.createElement('i')),
    })
  block.prepend(block.lastElementChild!)
  rt.dispatch({ type: 'app:init', app, version: '3.6.0', time: 1, vueTypes: {} })
  if (mode === 'visitor')
    rt.setPluginHookRunner(async (_, payload) => {
      const { treeNode } = payload as { treeNode: { tags: { label: string }[] } }
      treeNode.tags.push({ label: 'visited' })
    })
  let clock = 0
  vi.spyOn(performance, 'now').mockImplementation(() => (clock += 3))
  const pause = vi.fn(async () => {
    if (mode === 'unmount') rt.dispatch({ type: 'app:unmount', app, time: 2 })
  })
  vi.stubGlobal('scheduler', { yield: pause })
  try {
    const request = { type: 'components:treeChildren', appId, payload: { componentId } } as const
    const page = await rt.query(request)
    expect(pause).toHaveBeenCalled()
    if (mode === 'unmount') {
      expect(page.nodes).toEqual([])
      expect(pause).toHaveBeenCalledOnce()
      return
    }
    expect(page.nodes[0]?.id).toBe('app:0:10000')
    if (mode === 'visitor') expect(page.nodes[0]?.tags).toEqual([{ label: 'visited' }])
    pause.mockClear()
    await rt.query({ ...request, payload: { componentId, cursor: page.cursor } })
    expect(pause).not.toHaveBeenCalled()
    const sync = rt.components.readChildrenPage(appId, componentId, undefined, 1024)
    expect(sync.nodes[0]?.id).toBe('app:0:10000')
    expect(pause).not.toHaveBeenCalled()
  } finally {
    rt.dispose()
  }
})
