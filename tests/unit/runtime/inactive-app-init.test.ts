import { expect, it, vi } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../../fixtures/runtime'

it('defers root child counts until a client reads the live tree', async () => {
  const runtime = createDevtoolsRuntime({ collectionInitiallyActive: false })
  try {
    const { app } = createComponentTreeFixture(5)
    const count = vi.spyOn(runtime.registry, 'getComponentChildCount')
    runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
    expect(count).not.toHaveBeenCalled()
    expect(runtime.registry.getComponentId(app._instance)).toBe('app:0:root')
    app._instance.subTree.children.pop()
    runtime.setCollectionActive(true, 1)
    const tree = await runtime.query({ type: 'components:treeSnapshot', appId: 'app:0' })
    expect(tree.nodes).toHaveLength(4)
    expect(tree.nodes[0]!.childCount).toBe(3)
  } finally {
    runtime.dispose()
  }
})
