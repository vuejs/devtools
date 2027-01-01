// @vitest-environment happy-dom

import { describe, expect, it, vi } from 'vitest'
import { getFirstInspectableRootNode } from '../../../packages/kit/src/runtime/component-inspector'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../../fixtures/runtime'

describe('wide snapshot pruning and bounded root lookup', () => {
  it('bounds getFirstInspectableRootNode visits on huge empty Fragments', () => {
    let reads = 0
    const children = Array.from({ length: 5_000 }, () => ({
      get el() {
        reads++
        return document.createComment('empty')
      },
    }))
    const instance = { subTree: { children } }

    expect(getFirstInspectableRootNode(instance)).toBeUndefined()
    expect(reads).toBeLessThanOrEqual(1_024)
  })

  it('prunes wide layers before materializing children and updates collapsed childCount lazily on remove', async () => {
    const fixture = createComponentTreeFixture(2_000, { branching: 1_999 })
    const runtime = createDevtoolsRuntime()
    runtime.dispatch({
      type: 'app:init',
      app: fixture.app,
      version: '3.5.0',
      vueTypes: {},
      time: 1,
    })

    const ensureSpy = vi.spyOn(runtime.registry, 'ensureComponent')
    const snap = await runtime.query({
      type: 'components:treeSnapshot',
      appId: 'app:0',
      payload: { maxInitialNodes: 50 },
    })

    expect(snap.truncated).toBe(true)
    expect(snap.nodes).toHaveLength(1)
    expect(snap.nodes[0]?.childCount).toBe(1_999)
    // Only the root was ensured; the 1,999 pruned children were not materialized.
    expect(ensureSpy.mock.calls.length).toBeLessThanOrEqual(2)

    const patches: unknown[] = []
    runtime.subscribe('components:treePatched', (event) => {
      patches.push(...event.patches)
    })

    // Removing an unloaded visible child decrements the collapsed parent's childCount once.
    const removedChild = fixture.instances[10]!
    runtime.dispatch({
      type: 'component:remove',
      appId: 'app:0',
      instance: removedChild,
      parent: fixture.app._instance,
      time: 2,
    })
    // Duplicate remove for the same instance must not double-decrement.
    runtime.dispatch({
      type: 'component:remove',
      appId: 'app:0',
      instance: removedChild,
      parent: fixture.app._instance,
      time: 3,
    })
    // Removing a hidden component must not decrement childCount.
    const hiddenChild = {
      uid: 99_999,
      parent: fixture.app._instance,
      type: { name: 'Hidden', devtools: { hide: true } },
    }
    runtime.dispatch({
      type: 'component:remove',
      appId: 'app:0',
      instance: hiddenChild,
      parent: fixture.app._instance,
      time: 4,
    })

    expect(patches).toEqual([{ op: 'update', id: 'app:0:root', changes: { childCount: 1_998 } }])
    runtime.dispose()
  })
})
