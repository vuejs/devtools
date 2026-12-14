// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, setDevtoolsHook } from 'vue'
import { installDevtoolsHook } from '../../../packages/kit/src/hook/install'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import type { ComponentSnapshot } from '../../../packages/kit/src/runtime/registry'
import { createDevtoolsRpcServer } from '../../../packages/kit/src/rpc/server'
import { createDevtoolsRpcClient } from '../../../packages/kit/src/rpc/client'
import { measureRuntimeMessageBytes } from '../../../packages/kit/src/rpc/event-buffer'
import { createRpcChannelPair } from '../../helpers/rpc-channel'
import { createComponentTreeFixture, createKeepAliveFixture } from '../../fixtures/runtime'

const appId = 'app:0'
const rootId = 'app:0:root'
const childId = 'app:0:1'
const query = { type: 'components:treeSnapshot', appId } as const
type Visit = { treeNode: ComponentSnapshot; componentInstance: object; filter: string }
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function setup(app?: object) {
  const rt = createDevtoolsRuntime({ budget: { components: { updateDebounceMs: 0 } } })
  cleanup.push(() => rt.dispose())
  if (app) rt.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
  rt.setPluginHookRunner(async () => {})
  return rt
}

// The real slice checks time every 64 checkpoints. Cross its 4 ms threshold once.
function forceYield(run: () => void | Promise<void>, ready = () => true) {
  vi.spyOn(performance, 'now')
    .mockReturnValueOnce(0)
    .mockImplementation(() => (ready() ? 5 : 0))
  const pause = vi.fn(async () => {
    await run()
  })
  vi.stubGlobal('scheduler', { yield: pause })
  return pause
}

it('first snapshot follows a real keyed Vue reorder during a slice', async () => {
  const rt = setup()
  const installed = installDevtoolsHook({ runtime: rt, target: {} })
  vi.stubGlobal('__VUE_DEVTOOLS_GLOBAL_HOOK__', installed.hook)
  setDevtoolsHook(installed.hook as never, globalThis)
  const items = ref(Array.from({ length: 64 }, (_, i) => i))
  const Row = defineComponent({ name: 'Row', render: () => h('i') })
  const app = createApp({
    name: 'Root',
    render: () =>
      h(
        'div',
        items.value.map((key) => h(Row, { key })),
      ),
  })
  const el = document.createElement('div')
  document.body.append(el)
  app.mount(el)
  cleanup.push(() => {
    app.unmount()
    installed.dispose()
    setDevtoolsHook(undefined!, {})
    el.remove()
  })
  await nextTick()
  await rt.scheduler.flush()
  const raw: string[] = []
  rt.subscribe('component:update', (e) => raw.push(rt.registry.getComponentId(e.instance) ?? '?'))
  const pause = forceYield(async () => {
    items.value = [1, 0, ...items.value.slice(2)]
    await nextTick()
  })
  const first = await rt.query(query)
  await nextTick()
  await rt.scheduler.flush()
  const returned = first.nodes.slice(1, 3).map((n) => n.renderKey)
  const fresh = rt.components
    .snapshot(appId)
    .nodes.slice(1, 3)
    .map((n) => n.renderKey)
  expect(pause).toHaveBeenCalledOnce()
  expect(raw).toEqual([rootId])
  expect(fresh).toEqual([1, 0])
  expect(returned).toEqual(fresh)
})

it('a visible update must not be overwritten by the draft', async () => {
  const { app, instances } = createComponentTreeFixture(65, { branching: 64 })
  const rt = setup(app)
  rt.components.snapshot(appId)
  const names: string[] = []
  rt.subscribe('components:treePatched', (e) => {
    for (const p of e.patches) if (p.op === 'update' && p.changes.name) names.push(p.changes.name)
  })
  const child = instances[1]!
  const update = async (time: number) => {
    rt.dispatch({ type: 'component:update', appId, instance: child, parent: app._instance, time })
    await rt.scheduler.flush()
  }
  forceYield(async () => {
    child.type.name = 'Renamed'
    await update(2)
  })
  const snapshot = await rt.query(query)
  const returned = snapshot.nodes.find((n) => n.id === childId)?.name
  const before = [...names]
  await update(3)
  expect(before).toEqual(['Renamed'])
  expect({ returned, names }).toEqual({ returned: 'Renamed', names: ['Renamed'] })
})

it.each([false, true])('removal during the first slice (paused=%s)', async (paused) => {
  const { app, instances } = createComponentTreeFixture(65, { branching: 64 })
  const rt = setup(app)
  const removed = instances[1]!
  let visited = false
  rt.setPluginHookRunner(async (_, payload) => {
    if ((payload as Visit).componentInstance === removed) visited = true
  })
  forceYield(() => {
    if (paused) rt.setCollectionActive(false, 1)
    app._instance.subTree.children.shift()
    Object.assign(removed, { isUnmounted: true })
    rt.dispatch({ type: 'component:remove', appId, instance: removed, time: 2 })
    if (paused) rt.setCollectionActive(true, 1)
  })
  const result = await rt.query(query)
  const retained = result.nodes.some((n) => n.id === childId)
  expect({ visited, retained }).toEqual({ visited: false, retained: false })
})

it.each(['visitor', 'sync', 'page', 'reveal'])(
  'publication after a newer %s operation',
  async (mode) => {
    const { app, instances } = createComponentTreeFixture(4)
    const rt = setup(app)
    rt.budget.transport.maxMessageBytes = 1024
    // Give the second client a visible, collapsed root to expand or reveal.
    if (mode === 'page' || mode === 'reveal') {
      rt.setPluginHookRunner(async (_, payload) => {
        const { treeNode } = payload as Visit
        if (treeNode.id === rootId) treeNode.tags!.push({ label: 'x'.repeat(600) })
      })
      expect((await rt.query(query)).nodes).toHaveLength(1)
    }
    let enter!: () => void, release!: () => void
    const started = new Promise<void>((ok) => {
      enter = ok
    })
    const gate = new Promise<void>((ok) => {
      release = ok
    })
    let oldCalls = 0
    rt.setPluginHookRunner(async (_, payload) => {
      const { treeNode, filter } = payload as Visit
      if (filter !== 'old') return
      oldCalls++
      if (treeNode.id === rootId) {
        treeNode.tags!.push({ label: 'x'.repeat(600) })
        enter()
        await gate
      }
    })
    const first = rt.query({ ...query, payload: { filter: 'old' } })
    await started
    if (mode === 'sync') rt.setPluginHookRunner(undefined)
    if (mode === 'sync' || mode === 'visitor') await rt.query(query)
    if (mode === 'page')
      await rt.query({ type: 'components:treeChildren', appId, payload: { componentId: rootId } })
    if (mode === 'reveal') rt.components.revealPath(appId, childId)
    const state = () => ({
      visible: rt.components.isVisible(appId, childId),
      expanded: rt.components.isTrackingChildrenOf(appId, rootId),
      pending: rt.components.isPendingChild(instances[1]!),
    })
    const before = state()
    release()
    const old = await first
    const after = state()
    const patches: string[] = []
    rt.subscribe('components:treePatched', (e) => patches.push(...e.patches.map((p) => p.op)))
    app._instance.subTree.children.shift()
    rt.dispatch({ type: 'component:remove', appId, instance: instances[1], time: 3 })
    expect(oldCalls).toBe(mode === 'sync' ? 1 : 4)
    expect(before.visible).toBe(true)
    expect(old.nodes).toHaveLength(1)
    expect(after).toEqual(before)
    expect(patches).toContain('remove')
  },
)

it('a superseded traversal does not rewind a shared registry record', async () => {
  const { app } = createComponentTreeFixture(66, { branching: 65 })
  const rt = setup(app)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100)
  const last = () => rt.registry.getComponent('app:0:65', appId)?.updatedAt
  let newer: number | undefined
  forceYield(async () => {
    clock.mockReturnValue(200)
    await rt.query(query)
    newer = last()
  })
  await rt.query(query)
  expect(newer).toBe(200)
  expect(last()).toBe(newer)
})

it('KeepAlive retry must use the current inactive flag without replay', async () => {
  const { app, active, cached } = createKeepAliveFixture()
  const rt = setup(app)
  const parent = active.parent!
  let visits = 0
  rt.setPluginHookRunner(async (_, payload) => {
    const { componentInstance, treeNode } = payload as Visit
    if (componentInstance !== active) return
    treeNode.name = 'Decorated'
    delete treeNode.file
    treeNode.tags!.push({ label: 'once' })
    visits++
    if (visits !== 1) return
    parent.subTree.children = [{ component: cached }]
    Object.assign(active, { isDeactivated: true })
    const added = { ...cached, uid: 4, parent: app._instance }
    app._instance.subTree.children.push({ component: added })
    rt.dispatch({ type: 'component:add', appId, instance: added, parent: app._instance, time: 2 })
  })
  const result = await rt.query(query)
  const node = result.nodes.find((n) => n.name === 'Decorated')!
  expect(node.file).toBeUndefined()
  expect(node.tags).toEqual([{ label: 'once' }])
  const live = rt.registry.getComponent(node.id, appId)!.inactive
  expect(visits).toBe(1)
  expect(live).toBe(true)
  expect(node.inactive).toBe(true)
})

it.each(['unmount', 'dispose'])('stop the wide VNode walk on %s', async (mode) => {
  const { app } = createComponentTreeFixture(257, { branching: 256 })
  const rt = setup(app)
  const tree = app._instance.subTree
  Object.assign(tree, { el: document.createElement('ul') })
  let reads = 0
  for (const item of tree.children) {
    const instance = item.component
    Object.defineProperty(item, 'component', {
      get() {
        reads++
        return instance
      },
    })
  }
  let atPause = -1
  const visitor = vi.fn(async () => {})
  rt.setPluginHookRunner(visitor)
  forceYield(() => {
    atPause = reads
    if (mode === 'unmount') rt.dispatch({ type: 'app:unmount', app, time: 2 })
    else rt.dispose()
  })
  const result = await rt.query(query)
  expect(atPause).toBe(64)
  expect(result.nodes).toEqual([])
  expect(visitor).not.toHaveBeenCalled()
  expect(reads).toBe(atPause)
})

it.each(['unmount', 'dispose'])('stop serialization on %s', async (mode) => {
  const { app } = createComponentTreeFixture(130, { branching: 129 })
  const rt = setup(app)
  let visits = 0,
    retired = false,
    lateJSON = 0
  rt.setPluginHookRunner(async (_, payload) => {
    visits++
    const tag = {
      label: 'test',
      toJSON() {
        if (retired) lateJSON++
        return { label: 'test' }
      },
    }
    ;(payload as Visit).treeNode.tags!.push(tag)
  })
  // 259 walk + 130 visit checkpoints. #448 falls within measurement.
  const pause = forceYield(
    () => {
      retired = true
      if (mode === 'unmount') rt.dispatch({ type: 'app:unmount', app, time: 2 })
      else rt.dispose()
    },
    () => visits === 130,
  )
  const result = await rt.query(query)
  expect(pause).toHaveBeenCalledOnce()
  expect(result.nodes).toEqual([])
  expect(lateJSON).toBe(0)
})

it.each(['unmount', 'dispose'])('stop indexing after %s without publishing', async (mode) => {
  const { app } = createComponentTreeFixture(193, { branching: 192 })
  const rt = setup(app)
  let serialized = 0,
    retired = false,
    lateReads = 0
  rt.setPluginHookRunner(async (_, payload) => {
    const { treeNode } = payload as Visit
    const tag = {
      label: 'test',
      toJSON() {
        serialized++
        return { label: 'test' }
      },
    }
    treeNode.tags!.push(tag)
    const record = rt.registry.getComponent(treeNode.id, appId)!
    const id = record.id
    Object.defineProperty(record, 'id', {
      get() {
        if (retired) lateReads++
        return id
      },
    })
  })
  const pause = forceYield(
    () => {
      retired = true
      if (mode === 'unmount') rt.dispatch({ type: 'app:unmount', app, time: 2 })
      else rt.dispose()
    },
    () => serialized === 193,
  )
  const result = await rt.query(query)
  expect(pause).toHaveBeenCalledOnce()
  expect(result.nodes).toEqual([])
  expect(lateReads).toBe(0)
})

it.each(['unmount', 'dispose'])('no new visitor starts after %s', async (mode) => {
  const { app } = createComponentTreeFixture(4)
  const rt = setup(app)
  let calls = 0,
    completed = 0
  rt.setPluginHookRunner(async () => {
    calls++
    if (mode === 'unmount') rt.dispatch({ type: 'app:unmount', app, time: 2 })
    else rt.dispose()
    await Promise.resolve()
    completed++
  })
  const result = await rt.query(query)
  expect({ calls, completed, nodes: result.nodes.length }).toEqual({
    calls: 1,
    completed: 1,
    nodes: 0,
  })
})

it('KeepAlive excludes a hidden cached child from the expanded parent count', async () => {
  const { app, active, cached } = createKeepAliveFixture()
  Object.assign(cached.type, { devtools: { hide: true } })
  const rt = setup(app)
  const regular = rt.components.snapshot(appId)
  const visited = await rt.query(query)
  const count = (nodes: ComponentSnapshot[]) => ({
    parentCount: nodes.find((n) => n.id === childId)!.childCount,
    visible: nodes.filter((n) => n.parentId === childId).length,
  })
  expect(count(visited.nodes)).toEqual(count(regular.nodes))

  rt.budget.transport.maxMessageBytes = 1024
  active.type.__file = 'x'.repeat(1024)
  const truncated = await rt.query(query)
  expect(truncated.truncated).toBe(true)
  expect(rt.components.isPendingChild(active)).toBe(true)
  expect(rt.components.isPendingChild(cached)).toBe(false)
})

it('a concurrent version 9 to 10 transition still fits an exact RPC budget', async () => {
  const time = 1700000000000
  vi.spyOn(Date, 'now').mockReturnValue(time)
  const { app, instances } = createComponentTreeFixture(8)
  const rt = setup(app)
  const server = createDevtoolsRpcServer(rt)
  const [page, panel] = createRpcChannelPair()
  const connection = server.attach(page)
  const client = createDevtoolsRpcClient({ channel: panel })
  cleanup.push(() => {
    client.dispose()
    connection.dispose()
    server.dispose()
  })
  // app:init starts at 1. Seven reads advance to 8, with stable metadata.
  for (let i = 0; i < 6; i++) await rt.query(query)
  const base = await rt.query(query)
  expect(base.version).toBe(8)
  const limit = measureRuntimeMessageBytes(base)
  expect(limit).toBeGreaterThan(1024)
  rt.budget.transport.maxMessageBytes = limit
  let during = 0
  let rootVisits = 0
  rt.setPluginHookRunner(async (_, payload) => {
    if ((payload as Visit).treeNode.id !== rootId) return
    rootVisits++
    rt.dispatch({
      type: 'component:update',
      appId,
      instance: instances[1]!,
      parent: app._instance,
      time: time + 1,
    })
    await rt.scheduler.flush()
    during = rt.components.getVersion(appId)
  })
  expect(measureRuntimeMessageBytes({ ...base, version: 9 })).toBe(limit)
  expect(measureRuntimeMessageBytes({ ...base, version: 10 })).toBe(limit + 1)
  const actual = await client.query(query)
  expect(rootVisits).toBe(1)
  expect(during).toBe(9)
  expect(actual.version).toBe(10)
  expect(actual.truncated).toBe(true)
  expect(measureRuntimeMessageBytes(actual)).toBeLessThanOrEqual(limit)
})

it('bounds retries under repeated updates and invokes each visitor once', async () => {
  const { app } = createComponentTreeFixture(6)
  const rt = setup(app)
  const reads = vi.spyOn(rt.registry, 'ensureComponent')
  const visited = new Set<object>()
  rt.setPluginHookRunner(async (_, payload) => {
    const { componentInstance } = payload as Visit
    expect(visited.has(componentInstance)).toBe(false)
    visited.add(componentInstance)
    if (visited.size <= 2)
      rt.dispatch({
        type: 'component:update',
        appId,
        instance: app._instance,
        time: visited.size + 1,
      })
  })
  const result = await rt.query(query)
  expect(reads.mock.calls.filter(([, instance]) => instance === app._instance)).toHaveLength(3)
  expect(visited.size).toBe(6)
  expect(result.nodes).toHaveLength(6)
  expect(rt.components.isVisible(appId, childId)).toBe(true)
})

it('refits a wider version during measurement without restarting for an unread descendant', async () => {
  const time = 1700000000000
  vi.spyOn(Date, 'now').mockReturnValue(time)
  const { app, instances } = createComponentTreeFixture(194, { branching: 192 })
  const rt = setup(app)
  rt.budget.components.maxInitialDepth = 1
  for (let i = 0; i < 6; i++) await rt.query(query)
  const base = await rt.query(query)
  expect(base.version).toBe(8)
  const limit = measureRuntimeMessageBytes(base)
  rt.budget.transport.maxMessageBytes = limit
  await rt.query({ type: 'components:treeChildren', appId, payload: { componentId: childId } })
  const reads = vi.spyOn(rt.registry, 'ensureComponent')
  const visitor = vi.fn(async () => {})
  rt.setPluginHookRunner(visitor)
  const pause = forceYield(
    async () => {
      rt.dispatch({
        type: 'component:update',
        appId,
        instance: instances[193]!,
        parent: instances[1],
        time: time + 1,
      })
      await rt.scheduler.flush()
    },
    () => visitor.mock.calls.length === 193,
  )
  const result = await rt.query(query)
  expect(pause).toHaveBeenCalledOnce()
  expect(reads.mock.calls.filter(([, instance]) => instance === app._instance)).toHaveLength(1)
  expect(visitor).toHaveBeenCalledTimes(193)
  expect(result.version).toBe(10)
  expect(result.nodes).toHaveLength(1)
  expect(result.truncated).toBe(true)
  expect(measureRuntimeMessageBytes(result)).toBeLessThanOrEqual(limit)
})
