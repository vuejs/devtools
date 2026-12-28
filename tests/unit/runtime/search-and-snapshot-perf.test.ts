// @vitest-environment happy-dom

import { describe, expect, it, vi } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../../fixtures/runtime'

describe('component search and subtree cleanup', () => {
  it('searches the live tree without registering non-matching components', async () => {
    const fixture = createComponentTreeFixture(200)
    const runtime = createDevtoolsRuntime()
    runtime.dispatch({
      type: 'app:init',
      app: fixture.app,
      version: '3.5.0',
      vueTypes: {},
      time: 1,
    })
    expect(runtime.registry.getApp('app:0')?.components.size).toBe(1)

    const miss = await runtime.query({
      type: 'components:search',
      appId: 'app:0',
      payload: { filter: 'DoesNotExist', includeAncestors: true },
    })
    expect(miss.nodes).toEqual([])
    expect(runtime.registry.getApp('app:0')?.components.size).toBe(1)

    const hit = await runtime.query({
      type: 'components:search',
      appId: 'app:0',
      payload: { filter: 'FixtureComponent199', includeAncestors: true },
    })
    expect(hit.nodes.at(-1)?.name).toBe('FixtureComponent199')
    expect(runtime.registry.getApp('app:0')?.components.size).toBe(hit.nodes.length)
    runtime.dispose()
  })

  it('materializes shared ancestors only once per search', async () => {
    const { app, instances } = createComponentTreeFixture(5, { branching: 2 })
    instances[3]!.type.name = 'RowA'
    instances[4]!.type.name = 'RowB'
    const runtime = createDevtoolsRuntime()
    runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
    const ensure = vi.spyOn(runtime.registry, 'ensureComponent')

    const result = await runtime.query({
      type: 'components:search',
      appId: 'app:0',
      payload: { filter: 'Row', includeAncestors: true },
    })

    expect(result.nodes.map((node) => node.name)).toEqual([
      'FixtureRoot',
      'FixtureComponent1',
      'RowA',
      'RowB',
    ])
    expect(ensure).toHaveBeenCalledTimes(4)
    runtime.dispose()
  })

  it('cleans up descendant visibility and expansion sets when removing a parent subtree', async () => {
    const fixture = createComponentTreeFixture(5, { branching: 2 })
    const runtime = createDevtoolsRuntime({ budget: { components: { maxInitialDepth: 3 } } })
    runtime.dispatch({
      type: 'app:init',
      app: fixture.app,
      version: '3.5.0',
      vueTypes: {},
      time: 1,
    })
    const snap = await runtime.query({ type: 'components:treeSnapshot', appId: 'app:0' })
    expect(snap.nodes).toHaveLength(5)
    expect(runtime.components.isVisible('app:0', 'app:0:3')).toBe(true)

    runtime.dispatch({
      type: 'component:remove',
      appId: 'app:0',
      instance: fixture.instances[1]!,
      time: 2,
    })
    expect(runtime.components.isVisible('app:0', 'app:0:1')).toBe(false)
    expect(runtime.components.isVisible('app:0', 'app:0:3')).toBe(false)
    expect(runtime.components.isVisible('app:0', 'app:0:4')).toBe(false)
    runtime.dispose()
  })
})
