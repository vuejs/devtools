// @vitest-environment happy-dom

import { expect, it } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../../fixtures'

it('walks a wide parent once per snapshot, including depth fallback and pending children', async () => {
  const { app } = createComponentTreeFixture(101, { branching: 100 })
  const runtime = createDevtoolsRuntime({ budget: { transport: { maxMessageBytes: 1024 } } })
  runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
  const { subTree } = app._instance
  Object.assign(subTree, { el: document.createElement('div') })
  const children = subTree.children
  let reads = 0
  Object.defineProperty(subTree, 'children', {
    get() {
      reads++
      return children
    },
  })

  const snapshot = () => runtime.query({ type: 'components:treeSnapshot', appId: 'app:0' })
  const first = await snapshot()
  expect(first.truncated).toBe(true)
  expect(first.nodes[0]?.childCount).toBe(100)
  expect(reads).toBe(1)

  children.pop()
  expect((await snapshot()).nodes[0]?.childCount).toBe(99)
  expect(reads).toBe(2)
  runtime.dispose()
})

it('discards child lists when a walk throws and keeps inactive instances separate', () => {
  const { app, instances } = createComponentTreeFixture(3)
  const root = app._instance
  root.type.__isKeepAlive = true
  root.__v_cache = new Map([['inactive', root.subTree.children.pop()!]])
  const runtime = createDevtoolsRuntime()
  runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
  const registry = runtime.registry
  const record = registry.getComponent('app:0:root', 'app:0')!
  expect(() =>
    registry.withSnapshotChildren(() => {
      expect(registry.getComponentChildren(record)).toHaveLength(2)
      expect(registry.getInstanceChildren(root)).toHaveLength(1)
      throw new Error('interrupted')
    }),
  ).toThrow('interrupted')

  root.subTree.children.push({ component: instances[2]! })
  expect(registry.getInstanceChildren(root)).toHaveLength(2)
  runtime.dispose()
})
