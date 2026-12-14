import { expect, it, vi } from 'vitest'
import { createDevtoolsKit } from '../../../packages/kit/src/kit'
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

it('does not restore a removed component version after an asynchronous edit hook', async () => {
  const kit = createDevtoolsKit({
    target: { name: 'State version test' },
    hook: { install: false },
  })
  kit.install()
  const runtime = kit.runtime
  runtime.setCollectionActive(true, 1)
  const { app, instances } = createComponentTreeFixture(2)
  const componentId = 'app:0:1'
  let resume!: () => void
  let signalStarted!: () => void
  const paused = new Promise<void>((resolve) => {
    resume = resolve
  })
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve
  })

  try {
    runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
    runtime.components.snapshot('app:0')
    runtime.componentState.snapshot(componentId)
    const versions = runtime.componentState['versions']
    expect(versions.has(componentId)).toBe(true)
    const invalidated = vi.fn()
    runtime.subscribe('components:stateInvalidated', invalidated)

    await kit.plugins.register({ id: 'plugin:async-edit', app }, (api) => {
      api.on.editComponentState(async () => {
        signalStarted()
        await paused
      })
    })
    const edit = runtime.command({
      type: 'components:editState',
      appId: 'app:0',
      payload: { componentId, sectionId: 'custom', path: ['count'], value: 2 },
    })
    await started
    runtime.dispatch({ type: 'component:remove', appId: 'app:0', instance: instances[1]!, time: 2 })
    expect(versions.has(componentId)).toBe(false)
    resume()
    await edit

    expect.soft(versions.has(componentId)).toBe(false)
    expect.soft(invalidated).not.toHaveBeenCalledWith(expect.objectContaining({ reason: 'edit' }))
  } finally {
    resume()
    await kit.dispose()
  }
})
