// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { watch } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { createDevtoolsKit, type DevtoolsKit } from '../../../packages/kit/src/kit'
import {
  createDevtoolsRpcClient,
  type DevtoolsRpcClient,
} from '../../../packages/kit/src/rpc/client'
import { createComponentTreeFixture } from '../../fixtures/runtime'
import { createRpcChannelPair } from '../../helpers/rpc-channel'
import { buildComponentTree } from '../../../packages/client/src/composables/component-tree'
import {
  setComponentPageActive,
  stopDevtoolsClient,
  useDevtoolsClient,
} from '../../../packages/client/src/composables/devtools-client'

let kit: DevtoolsKit
let rpc: DevtoolsRpcClient
const panel = useDevtoolsClient()
const appId = 'app:0'
const root = 'app:0:root'
vi.mock('@vue/devtools-kit/client', async (actual) => ({
  ...(await actual()),
  connectDevtoolsClient: () => rpc,
}))

afterEach(async () => {
  stopDevtoolsClient()
  await kit.dispose()
  panel.components.value = []
  setComponentPageActive(true)
})

async function openTree(wide = false, visitor = false) {
  kit = createDevtoolsKit({
    target: { name: 'Fixture' },
    hook: { install: false },
    budget: {
      components: { maxInitialDepth: 1 },
      transport: { backpressure: 'pause-collection' },
      timeline: { maxBufferedEvents: 1 },
    },
  })
  const { app, instances } = createComponentTreeFixture(wide ? 1026 : 4, {
    branching: wide ? 1024 : 1,
  })
  const rt = kit.runtime
  rt.dispatch({ type: 'app:init', app, version: '3.5.47', vueTypes: {}, time: 1 })
  if (visitor)
    rt.setPluginHookRunner(
      async () => {},
      (key) => key === 'visitComponentTree',
    )
  const [server, channel] = createRpcChannelPair()
  kit.rpc.attach(server)
  rpc = createDevtoolsRpcClient({ channel })
  const listen = vi.spyOn(rpc, 'onEvent')
  await panel.refreshData()
  await flushPromises()
  expect(panel.error.value).toBeUndefined()
  return { rt, app, instances, emit: listen.mock.calls[0]![0] }
}

it.each(['wide tree refresh', 'visitor refresh', 'backpressure recovery'])(
  'keeps a live insertion under its unloaded parent after %s',
  async (mode) => {
    const wide = mode === 'wide tree refresh'
    const { rt, app, instances } = await openTree(wide, !wide)
    const parent = instances[wide ? 1 : 2]!
    const parentId = appId + ':' + parent.uid
    const ancestor = wide ? root : 'app:0:1'
    await panel.expandComponentTreeNode(ancestor)
    await panel.expandComponentTreeNode(parentId)
    expect(panel.components.value).toHaveLength(instances.length)
    if (mode === 'backpressure recovery') {
      for (const time of [10, 11])
        rt.events.dispatch({ type: 'timeline:layerAdded', time, layerId: String(time) })
      expect(rt.isCollectionActive()).toBe(false)
      rt.dispatch({ type: 'component:update', appId, instance: app._instance, time: 12 })
      await vi.waitFor(() => expect(panel.components.value).toHaveLength(2))
      expect(rt.isCollectionActive()).toBe(true)
    } else await panel.refreshData()
    expect(panel.components.value.some((n) => n.id === parentId)).toBe(false)
    const added = { ...parent, uid: 3000, parent, subTree: { children: [] } }
    const id = 'app:0:3000'
    let delivered = false
    rpc.onEvent((event) => {
      if (event.patches?.some((p) => p.op === 'insert' && p.node.id === id)) delivered = true
    })
    parent.subTree.children.push({ component: added })
    rt.dispatch({ type: 'component:add', appId, parent, instance: added, time: 20 })
    await rt.scheduler.flush()
    await vi.waitFor(() => expect(delivered).toBe(true))
    expect(buildComponentTree(panel.components.value, '').map((n) => n.id)).toEqual([root])
    await panel.expandComponentTreeNode(ancestor)
    expect(panel.components.value.find((n) => n.id === parentId)?.childCount).toBe(2)
    await panel.expandComponentTreeNode(parentId)
    expect(panel.components.value.filter((n) => n.id === id).map((n) => n.parentId)).toEqual([
      parentId,
    ])
  },
)

it.each(['page return', 'manual refresh'])(
  'keeps a removal that overtakes a tree snapshot during %s',
  async (mode) => {
    const { rt, app, instances } = await openTree()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const read = vi.fn(async () => {
      await gate
      return { inspectors: [] }
    })
    rt.registerQuery('inspectors:list', read)
    if (mode === 'page return') {
      setComponentPageActive(false)
      setComponentPageActive(true)
    } else void panel.refreshData()
    await flushPromises()
    expect(read).toHaveBeenCalledOnce()
    app._instance.subTree.children.pop()
    rt.dispatch({ type: 'component:remove', appId, instance: instances[1], time: 2 })
    await vi.waitFor(() => expect(panel.components.value).toHaveLength(1))
    release()
    await flushPromises()
    expect(panel.loading.value).toBe(false)
    expect(panel.components.value.map((n) => n.id)).toEqual([root])
  },
)

it('does not replay a buffered update that the incoming snapshot has already superseded', async () => {
  const { rt, app } = await openTree()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  rt.registerQuery('inspectors:list', async () => {
    await gate
    return { inspectors: [] }
  })
  // The transport batches events. The next read sees a newer value before the batch arrives.
  app._instance.type.name = 'Buffered'
  rt.dispatch({ type: 'component:update', appId, instance: app._instance, time: 2 })
  await rt.scheduler.flush()
  app._instance.type.name = 'Fresh'
  const refresh = panel.refreshData()
  await vi.waitFor(() => expect(panel.components.value[0]?.name).toBe('Buffered'))
  release()
  await refresh
  expect(panel.components.value[0]?.name).toBe('Fresh')
})

it.each([
  { mode: 'refresh', batches: 1000 },
  { mode: 'refresh', batches: 2001 },
  { mode: 'recovery', batches: 1001 },
])('bounds replay for $batches patch batches during a pending $mode', async ({ mode, batches }) => {
  const { rt, app, emit } = await openTree()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const read = vi.fn(async () => {
    const snapshot = rt.components.snapshot(appId)
    await gate
    return snapshot
  })
  rt.registerQuery('components:treeSnapshot', read)
  if (mode === 'refresh') void panel.refreshData()
  else emit({ type: 'components:treeInvalidated', appId, time: 1 })
  await flushPromises()
  expect(read).toHaveBeenCalledOnce()

  // Inject distinct RPC batches after transport coalescing. Only replay reads the version.
  let replayed = 0
  for (let i = 1; i <= batches; i++) {
    const name = 'Root' + i
    app._instance.type.name = name
    emit({
      type: 'components:treePatched',
      appId,
      time: i,
      get version() {
        replayed++
        return undefined
      },
      patches: [{ op: 'update', id: root, changes: { name } }],
    })
  }
  expect(panel.components.value[0]?.name).toBe(app._instance.type.name)
  expect(read).toHaveBeenCalledOnce()
  release()
  await flushPromises()
  const overflow = batches > 1000
  expect(replayed).toBe(overflow ? 0 : batches)
  expect(read).toHaveBeenCalledTimes(overflow ? 2 : 1)
  if (overflow)
    expect(panel.components.value[0]?.name).toBe(rt.registry.getComponent(root, appId)?.name)
  expect(panel.components.value[0]?.name).toBe(app._instance.type.name)
})

it('stops recording before synchronous listeners observe the committed tree', async () => {
  const { rt, emit } = await openTree()
  const read = vi.spyOn(rt.components, 'snapshot')
  let submitted = false
  const stop = watch(
    panel.components,
    () => {
      if (submitted) return
      submitted = true
      expect(panel.loading.value).toBe(true)
      // If the committed tree still collects events this burst would trigger a second snapshot.
      for (let i = 1; i <= 1001; i++) {
        emit({
          type: 'components:treePatched',
          appId,
          time: i,
          patches: [{ op: 'update', id: root, changes: { name: 'Live' + i } }],
        })
      }
    },
    { flush: 'sync' },
  )
  try {
    await panel.refreshData()
    await flushPromises()
    expect(read).toHaveBeenCalledOnce()
    expect(panel.components.value[0]?.name).toBe('Live1001')
  } finally {
    stop()
  }
})

it.each(['refresh', 'recovery'])(
  'ends a sustained burst during %s without cancelling the last expansion',
  async (mode) => {
    const { rt, app, emit } = await openTree()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const parent = 'app:0:1'
    rt.registerQuery('components:treeChildren', async () => {
      await gate
      return rt.components.readChildrenPage(
        appId,
        parent,
        undefined,
        rt.budget.transport.maxMessageBytes,
      )
    })
    const rename = (name: string) =>
      emit({
        type: 'components:treePatched',
        appId,
        time: 1,
        patches: [{ op: 'update', id: root, changes: { name } }],
      })
    let reads = 0
    let expansion: Promise<void> | undefined
    rt.registerQuery('components:treeSnapshot', () => {
      app._instance.type.name = 'Snapshot ' + ++reads
      const snapshot = rt.components.snapshot(appId)
      // Stop injecting after six rounds so a regression fails instead of hanging the suite.
      if (reads <= 6) for (let i = 0; i < 1002; i++) rename('During ' + reads)
      if (reads === 3) expansion = panel.expandComponentTreeNode(parent)
      return snapshot
    })
    if (mode === 'refresh') await panel.refreshData()
    else emit({ type: 'components:treeInvalidated', appId, time: 1 })
    await flushPromises()
    const committed = panel.components.value[0]?.name
    rename('After')
    release()
    await expansion
    await flushPromises()
    expect(reads).toBe(3)
    expect(committed).toBe('Snapshot 3')
    expect(panel.components.value[0]?.name).toBe('After')
    expect(panel.components.value.some((node) => node.id === 'app:0:2')).toBe(true)
  },
)

it('resets the overflow count when a normal tree commits', async () => {
  const { rt, emit } = await openTree()
  let reads = 0
  rt.registerQuery('components:treeSnapshot', () => {
    const snapshot = rt.components.snapshot(appId)
    if (++reads % 3)
      for (let i = 0; i < 1001; i++)
        emit({
          type: 'components:treePatched',
          appId,
          time: i,
          patches: [{ op: 'update', id: root, changes: { updatedAt: i } }],
        })
    return snapshot
  })
  for (const expected of [3, 6]) {
    emit({ type: 'components:treeInvalidated', appId, time: 1 })
    await flushPromises()
    expect(reads).toBe(expected)
  }
})

it.each([
  { batch: 1, delta: 1 },
  { batch: 1001, delta: 1 },
  { batch: 1002, delta: 1 },
  { batch: 1002, delta: 0 },
  { batch: 1002, delta: -1 },
])(
  'replays only newer removals at fallback (batch $batch, version delta $delta)',
  async ({ batch, delta }) => {
    const { rt, emit } = await openTree()
    let reads = 0
    const child = 'app:0:1'
    rt.registerQuery('components:treeSnapshot', () => {
      const snapshot = rt.components.snapshot(appId)
      if (++reads > 3) return snapshot
      for (let i = 1; i <= 1002; i++) {
        const remove = reads === 3 && i === batch
        emit({
          type: 'components:treePatched',
          appId,
          time: i,
          version: snapshot.version + (remove ? delta : 1),
          patches: remove
            ? [{ op: 'remove', id: child }]
            : [{ op: 'update', id: root, changes: { updatedAt: i } }],
        })
      }
      if (reads === 3) {
        // A late duplicate must not lower the version of a newer removal.
        emit({
          type: 'components:treePatched',
          appId,
          time: 1003,
          version: snapshot.version,
          patches: [{ op: 'remove', id: child }],
        })
      }
      return snapshot
    })
    await panel.refreshData()
    await flushPromises()
    expect(reads).toBe(3)
    expect(panel.components.value.map((node) => node.id)).toEqual(
      delta > 0 ? [root] : [root, child],
    )
  },
)

it.each([
  { insertVersion: 4, retained: false },
  { insertVersion: 5, retained: true },
  { insertVersion: 7, retained: true },
])(
  'handles KeepAlive reactivation at fallback after a v5 removal and v$insertVersion insertion',
  async ({ insertVersion, retained }) => {
    const { rt, emit } = await openTree()
    let reads = 0
    rt.registerQuery('components:treeSnapshot', () => {
      const snapshot = { ...rt.components.snapshot(appId), version: 4 }
      if (++reads > 3) return snapshot
      for (let i = 0; i < 1001; i++) {
        emit({
          type: 'components:treePatched',
          appId,
          time: i,
          patches: [{ op: 'update', id: root, changes: { updatedAt: i } }],
        })
      }
      if (reads === 3) {
        // Deactivation and reactivation reuse the component ID.
        const node = snapshot.nodes[1]!
        const remove = { op: 'remove' as const, id: node.id }
        const insert = { op: 'insert' as const, node }
        // Coalesced patches share the event version and retain their original order.
        emit({
          type: 'components:treePatched',
          appId,
          time: 1002,
          version: 5,
          patches: insertVersion === 5 ? [remove, insert] : [remove],
        })
        if (insertVersion !== 5) {
          emit({
            type: 'components:treePatched',
            appId,
            time: 1003,
            version: insertVersion,
            patches: [insert],
          })
        }
      }
      return snapshot
    })
    await panel.refreshData()
    await flushPromises()
    expect(reads).toBe(3)
    expect(panel.components.value.map((node) => node.id)).toEqual(
      retained ? [root, 'app:0:1'] : [root],
    )
  },
)
