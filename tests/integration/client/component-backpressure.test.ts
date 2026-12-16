// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createDevtoolsKit, type DevtoolsKit } from '../../../packages/kit/src/kit'
import { installDevtoolsHook } from '../../../packages/kit/src/hook/install'
import {
  createDevtoolsRpcClient,
  type DevtoolsRpcClient,
} from '../../../packages/kit/src/rpc/client'
import { DEVTOOLS_RPC_EVENTS } from '../../../packages/kit/src/rpc/constants'
import type { DevtoolsRpcEvent } from '../../../packages/kit/src/rpc/types'
import { defaultRuntimeBudget } from '../../../packages/kit/src/runtime/budget'
import { createComponentTreeFixture } from '../../fixtures/runtime'
import { createRpcChannelPair } from '../../helpers/rpc-channel'
import {
  useDevtoolsClient,
  stopDevtoolsClient,
  setComponentPageActive,
} from '../../../packages/client/src/composables/devtools-client'

let kit: DevtoolsKit
let rpc: DevtoolsRpcClient
const panel = useDevtoolsClient()
const appId = 'app:0'
vi.mock('@vue/devtools-kit/client', async (actual) => ({
  ...(await actual()),
  connectDevtoolsClient: () => rpc,
}))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  kit = createDevtoolsKit({
    target: { name: 'pressure' },
    hook: { install: false },
    budget: { transport: { backpressure: 'pause-collection' }, timeline: { maxBufferedEvents: 1 } },
  })
})

afterEach(async () => {
  stopDevtoolsClient()
  await kit.dispose()
  panel.components.value = []
  setComponentPageActive(true)
  vi.useRealTimers()
})

function connect() {
  const [server, channel] = createRpcChannelPair()
  let release!: () => void
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  let slow = false
  const events: DevtoolsRpcEvent[] = []
  const handle = kit.rpc.attach({
    ...server,
    post(message) {
      if (slow && (message as { m: string }).m === DEVTOOLS_RPC_EVENTS) {
        slow = false
        return waiting.then(() => server.post(message))
      }
      return server.post(message)
    },
  })
  const client = createDevtoolsRpcClient({ channel })
  client.onEvent((event) => events.push(event))
  return {
    client,
    handle,
    events,
    release,
    delay: () => {
      slow = true
    },
  }
}

function send(time: number, layerId = 'layer-' + time) {
  kit.runtime.events.dispatch({ type: 'timeline:layerAdded', time, layerId })
}

async function openTree() {
  const { app, instances } = createComponentTreeFixture(2)
  const rt = kit.runtime
  rt.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 0 })
  const { client, events } = connect()
  rpc = client
  await panel.refreshData()
  await flushPromises()
  return { rt, root: app._instance, child: instances[1]!, events, queries: vi.spyOn(rpc, 'query') }
}

async function pause(peer: ReturnType<typeof connect>) {
  peer.delay()
  send(1)
  await vi.advanceTimersByTimeAsync(20)
  send(2)
  send(3)
  await vi.advanceTimersByTimeAsync(40)
  expect(kit.runtime.isCollectionActive()).toBe(false)
}

it('delivers every tree patch when the default event buffer overflows', async () => {
  const { rt, root, child, events, queries } = await openTree()
  const capacity = defaultRuntimeBudget.timeline.maxBufferedEvents
  rt.budget.timeline.maxBufferedEvents = capacity
  rt.budget.transport.backpressure = defaultRuntimeBudget.transport.backpressure
  for (let i = 1; i <= capacity; i++) send(i, 'filler')

  const added = { ...child, uid: 2, type: { ...child.type, name: 'Added' } }
  root.subTree.children.push({ component: added })
  rt.dispatch({ type: 'component:add', appId, instance: added, parent: root, time: 1 })
  await rt.scheduler.flush()
  added.type.name = 'Renamed'
  rt.dispatch({ type: 'component:update', appId, instance: added, parent: root, time: 2 })
  await rt.scheduler.flush()
  root.subTree.children.shift()
  rt.dispatch({ type: 'component:remove', appId, instance: child, time: 3 })
  send(capacity + 1, 'filler')
  await vi.advanceTimersByTimeAsync(1000)

  const fillers = events.filter((event) => event.type === 'timeline:layerAdded')
  expect(fillers).toHaveLength(capacity)
  expect(fillers[0]?.time).toBe(2)
  expect(events.flatMap((event) => event.patches ?? [])).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ op: 'insert', node: expect.objectContaining({ id: 'app:0:2' }) }),
      expect.objectContaining({
        op: 'update',
        id: 'app:0:2',
        changes: expect.objectContaining({ name: 'Renamed' }),
      }),
      { op: 'remove', id: 'app:0:1' },
    ]),
  )
  const records = [...rt.registry.getApp(appId)!.components.values()]
  expect(panel.components.value.map((n) => [n.id, n.name, n.parentId])).toEqual(
    records.map((n) => [n.id, n.name, n.parentId]),
  )
  expect(panel.components.value[0]?.childCount).toBe(1)
  expect(queries).not.toHaveBeenCalled()
})

it('delivers a queued tree invalidation when the buffer overflows again after resume', async () => {
  const { rt, root, child, events, queries } = await openTree()
  send(1)
  send(2)
  expect(rt.isCollectionPaused()).toBe(true)
  child.type.name = 'Renamed'
  rt.dispatch({ type: 'component:update', appId, instance: child, parent: root, time: 3 })
  await vi.advanceTimersByTimeAsync(16)
  expect(rt.isCollectionActive()).toBe(true)
  expect(rt.performance.snapshot().bufferedEvents).toBe(1)

  // Drop the oldest unkeyed event while the recovery signal is still queued.
  rt.budget.transport.backpressure = 'drop-oldest'
  send(4)
  send(5)
  await vi.advanceTimersByTimeAsync(100)
  expect(events.map((e) => e.type)).toEqual([
    'timeline:layerAdded',
    'components:treeInvalidated',
    'timeline:layerAdded',
  ])
  expect(events.at(-1)?.time).toBe(5)
  expect(queries.mock.calls.filter(([q]) => q.type === 'components:treeSnapshot')).toHaveLength(1)
  expect(panel.components.value[1]?.name).toBe('Renamed')
})

it('requests one tree snapshot per pause cycle despite repeated updates', async () => {
  const { rt, root, child, events, queries } = await openTree()
  for (let cycle = 1; cycle <= 5; cycle++) {
    send(2 * cycle - 1)
    send(2 * cycle)
    expect(rt.isCollectionPaused()).toBe(true)
    for (let i = 1; i <= 3; i++) {
      child.type.name = `v${cycle}.${i}`
      rt.dispatch({ type: 'component:update', appId, instance: child, parent: root, time: cycle })
    }
    await vi.advanceTimersByTimeAsync(16)
    expect(rt.isCollectionActive()).toBe(true)
  }
  await vi.advanceTimersByTimeAsync(2000)
  expect(events.filter((e) => e.type === 'components:treeInvalidated')).toHaveLength(5)
  expect(queries.mock.calls.filter(([q]) => q.type === 'components:treeSnapshot')).toHaveLength(5)
  expect(panel.components.value[1]?.name).toBe('v5.3')
})

it('holds a second batch until a slow post settles, then resumes in order', async () => {
  const peer = connect()
  await pause(peer)
  await vi.advanceTimersByTimeAsync(1000)
  expect(kit.runtime.isCollectionActive()).toBe(false)
  expect(peer.events).toHaveLength(0)
  peer.release()
  await vi.advanceTimersByTimeAsync(50)
  expect(kit.runtime.isCollectionActive()).toBe(true)
  expect(peer.events.map((e) => e.time)).toEqual([1, 2])
  peer.client.dispose()
})

it('retires paused removals immediately and restores missed additions and updates on resume', async () => {
  const { app, instances } = createComponentTreeFixture(3)
  const rt = kit.runtime
  const installed = installDevtoolsHook({ runtime: rt, target: {} })
  const { hook } = installed
  rt.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 0 })
  const peer = connect()
  rpc = peer.client
  await panel.refreshData()
  await flushPromises()
  const removed = 'app:0:1'
  rt.componentState.snapshot(removed)
  const versions = rt.componentState['versions']
  expect(versions.has(removed)).toBe(true)
  await pause(peer)
  const root = app._instance
  root.subTree.children.shift()
  hook.emit('component:removed', app, 1, 0, instances[1])
  instances[2]!.type.name = 'Renamed'
  hook.emit('component:updated', app, 2, 0, instances[2])
  const added = { ...instances[1]!, uid: 3, type: { name: 'Added', __file: 'added.vue' } }
  root.subTree.children.push({ component: added })
  hook.emit('component:added', app, 3, 0, added)
  expect.soft(rt.registry.getComponent(removed)).toBeUndefined()
  expect.soft(versions.has(removed)).toBe(false)
  const calls = vi.spyOn(rpc, 'query')
  peer.release()
  await vi.advanceTimersByTimeAsync(500)
  await flushPromises()
  expect(rt.isCollectionActive()).toBe(true)
  expect
    .soft(peer.events.some((e) => e.patches?.some((p) => p.op === 'remove' && p.id === removed)))
    .toBe(true)
  expect
    .soft(panel.components.value.map((n) => n.name))
    .toEqual(['FixtureRoot', 'Renamed', 'Added'])
  expect(peer.events.map((e) => e.type)).toEqual([
    'timeline:layerAdded',
    'timeline:layerAdded',
    'components:treePatched',
    'components:stateInvalidated',
    'components:treeInvalidated',
  ])
  expect(calls.mock.calls.map(([q]) => q.type)).toEqual([
    'components:treeSnapshot',
    'components:stateSnapshot',
  ])
  installed.dispose()
})

it('does not send a discarded batch or its resync to a new connection', async () => {
  const { app } = createComponentTreeFixture(2)
  const rt = kit.runtime
  rt.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 0 })
  const old = connect()
  await pause(old)
  rt.dispatch({ type: 'component:update', appId, instance: app._instance, time: 2 })
  old.handle.dispose()
  old.client.dispose()
  const fresh = connect()
  send(4)
  await vi.advanceTimersByTimeAsync(40)
  old.release()
  await vi.advanceTimersByTimeAsync(13000)
  expect(fresh.events.map((e) => e.time)).toEqual([4])
  expect(rt.performance.snapshot()).toMatchObject({
    attachedClients: 1,
    collectionActive: true,
    bufferedEvents: 0,
  })
  fresh.client.dispose()
})

it('restores only the selected path and notifies each panel once per affected app', async () => {
  // Keep both siblings on one page so the request count only measures path restoration.
  vi.spyOn(performance, 'now').mockReturnValue(0)
  const { app, instances } = createComponentTreeFixture(7, { branching: 2 })
  const rt = kit.runtime
  rt.budget.components.maxInitialDepth = 1
  rt.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 0 })
  const other = createComponentTreeFixture(1).app
  rt.dispatch({ type: 'app:init', app: other, version: '3.5.0', vueTypes: {}, time: 0 })
  const a = connect(),
    b = connect()
  rpc = a.client
  await panel.refreshData()
  await panel.expandComponentTreeNode('app:0:1')
  await panel.expandComponentTreeNode('app:0:2')
  expect(panel.components.value).toHaveLength(7)
  panel.selectComponent('app:0:3')
  await flushPromises()
  const calls = vi.spyOn(rpc, 'query')
  const pages = vi.spyOn(rt.components, 'readChildrenPage')
  await pause(a)
  instances[3]!.type.name = 'Latest'
  for (const i of [3, 3, 5])
    rt.dispatch({ type: 'component:update', appId, instance: instances[i]!, time: 4 })
  rt.dispatch({ type: 'component:update', appId: 'app:1', instance: other._instance, time: 5 })
  a.release()
  await vi.advanceTimersByTimeAsync(300)
  await flushPromises()
  for (const peer of [a, b])
    expect(
      peer.events.filter((e) => e.type === 'components:treeInvalidated').map((e) => e.appId),
    ).toEqual([appId, 'app:1'])
  expect(panel.selectedComponentId.value).toBe('app:0:3')
  expect(panel.selectedComponent.value?.name).toBe('Latest')
  expect(pages.mock.calls.map(([, parent]) => parent)).toEqual(['app:0:1'])
  expect(panel.components.value.some((n) => n.parentId === 'app:0:2')).toBe(false)
  expect(calls.mock.calls.filter(([q]) => q.type === 'components:treeSnapshot')).toHaveLength(1)
  expect(calls.mock.calls.every(([q]) => q.appId === appId)).toBe(true)
  b.client.dispose()
})

it('does not page a previously expanded 1200-child root again after tree invalidation', async () => {
  const { app } = createComponentTreeFixture(1201, { branching: 1200 })
  const rt = kit.runtime
  rt.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 0 })
  const peer = connect()
  rpc = peer.client
  await panel.refreshData()
  const expanded = panel.expandComponentTreeNode('app:0:root')
  await vi.advanceTimersByTimeAsync(100)
  await expanded
  expect(panel.components.value).toHaveLength(1201)
  const pages = vi.spyOn(rt.components, 'readChildrenPage')
  rt.events.dispatch({ type: 'components:treeInvalidated', appId, time: 1 })
  await vi.advanceTimersByTimeAsync(200)
  expect(pages).not.toHaveBeenCalled()
  expect(panel.components.value).toHaveLength(1)
  expect(panel.components.value[0]?.childCount).toBe(1200)
})

it('waits for the component page before reading a tree invalidated during a pause', async () => {
  const { app } = createComponentTreeFixture(2)
  const rt = kit.runtime
  rt.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 0 })
  const peer = connect()
  rpc = peer.client
  await panel.refreshData()
  await flushPromises()
  setComponentPageActive(false)
  const calls = vi.spyOn(rpc, 'query')
  await pause(peer)
  app._instance.type.name = 'Changed'
  rt.dispatch({ type: 'component:update', appId, instance: app._instance, time: 2 })
  peer.release()
  await vi.advanceTimersByTimeAsync(100)
  expect(calls).not.toHaveBeenCalled()
  setComponentPageActive(true)
  await flushPromises()
  expect(panel.components.value[0]?.name).toBe('Changed')
})

it('does not refresh an active panel for normal component patches', async () => {
  const { app, instances } = createComponentTreeFixture(2)
  const rt = kit.runtime
  rt.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 0 })
  const peer = connect()
  rpc = peer.client
  await panel.refreshData()
  await flushPromises()
  const calls = vi.spyOn(rpc, 'query')
  instances[1]!.type.name = 'Updated'
  rt.dispatch({
    type: 'component:update',
    appId,
    instance: instances[1]!,
    parent: app._instance,
    time: 2,
  })
  await rt.scheduler.flush()
  await vi.advanceTimersByTimeAsync(60)
  expect(panel.components.value[1]?.name).toBe('Updated')
  expect(calls).not.toHaveBeenCalled()
  expect(peer.events.map((e) => e.type)).toEqual(['components:treePatched'])
})

it('replays a removal that overtakes a recovery snapshot', async () => {
  const { app, instances } = createComponentTreeFixture(2)
  const rt = kit.runtime
  rt.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 0 })
  const peer = connect()
  rpc = peer.client
  await panel.refreshData()
  await flushPromises()
  const snapshot = rt.components.snapshot(appId)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const read = vi.fn(async () => {
    await gate
    return snapshot
  })
  rt.registerQuery('components:treeSnapshot', read)
  await pause(peer)
  rt.dispatch({ type: 'component:update', appId, instance: app._instance, time: 4 })
  peer.release()
  await vi.advanceTimersByTimeAsync(50)
  expect(read).toHaveBeenCalledOnce()
  app._instance.subTree.children.shift()
  rt.dispatch({ type: 'component:remove', appId, instance: instances[1], time: 5 })
  await vi.advanceTimersByTimeAsync(30)
  expect(panel.components.value).toHaveLength(1)
  release()
  await flushPromises()
  expect(panel.components.value).toHaveLength(1)
})
