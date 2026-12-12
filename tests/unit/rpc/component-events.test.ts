import { expect, it } from 'vitest'
import { createComponentEventFilter } from '../../../packages/kit/src/rpc/component-events'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import type { RuntimeDomainEvent } from '../../../packages/kit/src/runtime/types'
import { createComponentTreeFixture } from '../../fixtures/runtime'

it('forwards inspected updates, explicit edits and structural changes', () => {
  const runtime = createDevtoolsRuntime()
  try {
    const filter = createComponentEventFilter(runtime)
    const { app } = createComponentTreeFixture(3)
    runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
    runtime.components.snapshot()
    const appId = 'app:0'
    const id = 'app:0:1'
    const base = { appId, version: 2, time: 2 }
    const update = {
      ...base,
      type: 'components:stateInvalidated',
      componentId: id,
      reason: 'update',
    } as const
    expect(filter.accepts(update)).toBe(false)
    expect(filter.accepts({ ...update, reason: 'edit' })).toBe(true)
    for (const componentId of [id, 'app:0:2']) {
      filter.observe({ type: 'components:stateSnapshot', appId, payload: { componentId } })
      expect(filter.accepts({ ...update, componentId })).toBe(true)
    }
    expect(filter.accepts(update)).toBe(true)
    filter.clear()
    expect(filter.accepts(update)).toBe(false)

    const tree: RuntimeDomainEvent = {
      ...base,
      type: 'components:treePatched',
      patches: [{ op: 'update', id, changes: { updatedAt: 2 } }],
    }
    expect(filter.accepts(tree)).toBe(false)
    tree.patches.push({ op: 'update', id, changes: { renderKey: undefined } })
    expect(filter.accepts(tree)).toBe(true)
    tree.patches.push({ op: 'remove', id })
    expect(filter.accepts(tree)).toBe(true)
    expect(tree.patches).toHaveLength(3)
  } finally {
    runtime.dispose()
  }
})
