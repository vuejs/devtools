import { expect, it } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../../fixtures/runtime'

it('can skip graph collection without changing state entries or the default response', async () => {
  const runtime = createDevtoolsRuntime()
  try {
    const { app } = createComponentTreeFixture(1)
    const count = { __v_isRef: true, value: 42 }
    Object.assign(app._instance, { setupState: { count } })
    runtime.dispatch({ type: 'app:init', app, version: '3.6.0', vueTypes: {}, time: 1 })
    const query = (includeReactivityGraph?: boolean) =>
      runtime.query({
        type: 'components:stateSnapshot',
        appId: 'app:0',
        payload: { componentId: 'app:0:root', includeReactivityGraph },
      })
    const full = await query()
    expect(full?.reactivityGraph?.nodes).toHaveLength(1)
    const state = await query(false)
    expect(state?.reactivityGraph).toBeUndefined()
    expect(state?.sections).toEqual(full?.sections)
    expect((await query(true))?.reactivityGraph).toEqual(full?.reactivityGraph)
  } finally {
    runtime.dispose()
  }
})
