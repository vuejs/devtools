import { expect, it } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../../fixtures'

it('retires removed versions after invalidation and isolates app teardown', () => {
  const runtime = createDevtoolsRuntime()
  const { app, instances } = createComponentTreeFixture(2)
  const other = createComponentTreeFixture(1).app
  const mount = (target: typeof app) =>
    runtime.dispatch({ type: 'app:init', app: target, version: '3.5.0', vueTypes: {}, time: 1 })
  mount(app)
  mount(other)
  try {
    const state = runtime.componentState
    const root = 'app:0:root'
    const child = 'app:0:1'
    const sibling = 'app:1:root'
    runtime.components.snapshot('app:0')
    expect(state.snapshot(child)?.version).toBe(1)
    state.invalidate(root)
    state.invalidate(sibling)
    let removedVersion = 0
    runtime.subscribe('components:stateInvalidated', (event) => {
      if (event.reason === 'remove') removedVersion = event.version
    })
    runtime.dispatch({
      type: 'component:remove',
      appId: 'app:0',
      instance: instances[1]!,
      time: 2,
    })
    expect(removedVersion).toBe(2)
    runtime.components.snapshot('app:0')
    expect(state.snapshot(child)?.version).toBe(1)

    runtime.dispatch({ type: 'app:unmount', app, time: 3 })
    expect(state.invalidate(sibling)).toBe(2)
    expect(state.invalidate(root)).toBe(1)
    expect(state.invalidate(child)).toBe(1)
  } finally {
    runtime.dispose()
  }
})
