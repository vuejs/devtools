import { expect, it, onTestFinished, vi } from 'vitest'
import { createDevtoolsKit } from '../../../packages/kit/src/kit'
import { createComponentTreeFixture } from '../../fixtures'
import { createRpcChannelPair } from '../../helpers/rpc-channel'

async function connectToTrackedTree() {
  vi.useFakeTimers()
  const kit = createDevtoolsKit({
    target: { name: 'Test' },
    budget: { components: { updateDebounceMs: 50 } },
  })
  onTestFinished(async () => {
    await kit.dispose()
    vi.useRealTimers()
  })

  const { runtime } = kit
  const { app, instances } = createComponentTreeFixture(3)
  const connect = () => kit.rpc.attach(createRpcChannelPair()[0])
  const connection = connect()
  runtime.dispatch({ type: 'app:init', app, time: 1, version: '3.5.0', vueTypes: {} })
  const refreshTree = () => runtime.query({ type: 'components:treeSnapshot', appId: 'app:0' })
  await refreshTree()

  function update(index: number, time: number) {
    const instance = instances[index]!
    runtime.dispatch({
      type: 'component:update',
      appId: 'app:0',
      instance,
      parent: instance.parent,
      time,
    })
  }
  return { runtime, connect, connection, refreshTree, update }
}

it('discards debounced updates when the last client disconnects', async () => {
  const { runtime, connection, update } = await connectToTrackedTree()
  const childRecord = () => runtime.registry.getComponent('app:0:1')
  expect(childRecord()).toBeDefined()
  update(1, 2)
  connection.dispose()
  expect(childRecord()).toBeUndefined()

  await vi.advanceTimersByTimeAsync(50)
  expect(childRecord()).toBeUndefined()
})

it('preserves debounced updates while another client is connected', async () => {
  const { runtime, connect, connection, update } = await connectToTrackedTree()
  connect()
  update(1, 2)
  connection.dispose()

  await vi.advanceTimersByTimeAsync(50)
  expect(runtime.registry.getComponent('app:0:1')?.updatedAt).toBe(2)
})

it('cancels remaining updates in a yielded batch and processes updates after reconnect', async () => {
  const { runtime, connect, connection, refreshTree, update } = await connectToTrackedTree()
  const changed = vi.fn()
  runtime.subscribe('components:changed', changed)
  update(1, 2)
  update(2, 3)
  vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(4)
  const batch = runtime.scheduler.flush()
  await Promise.resolve()
  expect(changed).toHaveBeenCalledTimes(1)
  expect(runtime.registry.getComponent('app:0:1')?.updatedAt).toBe(2)

  connection.dispose()
  connect()
  await refreshTree()
  update(1, 4)
  await vi.runAllTimersAsync()
  await batch

  expect(changed).toHaveBeenCalledTimes(2)
  expect(runtime.registry.getComponent('app:0:1')?.updatedAt).toBe(4)
})
