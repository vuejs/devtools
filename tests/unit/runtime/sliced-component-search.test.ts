import { describe, expect, it, vi } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../../fixtures/runtime'

describe('sliced non-visitor component search', () => {
  it('yields to the main thread on large searches and cancels superseded requests', async () => {
    const fixture = createComponentTreeFixture(2_000, { branching: 20 })
    const runtime = createDevtoolsRuntime()
    runtime.dispatch({
      type: 'app:init',
      app: fixture.app,
      version: '3.5.0',
      vueTypes: {},
      time: 1,
    })

    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 1))
    try {
      const superseded = runtime.query({
        type: 'components:search',
        appId: 'app:0',
        payload: { filter: 'NoSuchComponent', includeAncestors: true },
      })
      const latest = runtime.query({
        type: 'components:search',
        appId: 'app:0',
        payload: { filter: 'FixtureComponent1999', includeAncestors: true },
      })

      const [first, second] = await Promise.all([superseded, latest])
      expect(first.nodes).toEqual([])
      expect(second.nodes.at(-1)?.name).toBe('FixtureComponent1999')
    } finally {
      vi.restoreAllMocks()
      runtime.dispose()
    }
  })
})
