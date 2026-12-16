// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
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

// The real slice checks time every 64 checkpoints. Cross its slice threshold once.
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

describe.each(['unmount', 'dispose'])('stop the snapshot on %s', (mode) => {
  it.each(['walk', 'visit', 'measurement', 'indexing'])('during %s', async (phase) => {
    const { app } = createComponentTreeFixture(257, { branching: 256 })
    const rt = setup(app)
    let retired = false,
      reads = 0,
      visits = 0,
      completed = 0,
      serialized = 0,
      lateWork = 0
    function retire() {
      retired = true
      if (mode === 'unmount') rt.dispatch({ type: 'app:unmount', app, time: 2 })
      else rt.dispose()
    }
    const tree = app._instance.subTree
    Object.assign(tree, { el: document.createElement('ul') })
    for (const item of tree.children) {
      const instance = item.component
      Object.defineProperty(item, 'component', {
        get() {
          reads++
          if (retired) lateWork++
          return instance
        },
      })
    }
    rt.setPluginHookRunner(async (_, payload) => {
      visits++
      if (phase === 'visit') {
        retire()
        await Promise.resolve()
        completed++
        return
      }
      const { treeNode } = payload as Visit
      const tag = {
        label: 'test',
        toJSON() {
          if (retired) lateWork++
          serialized++
          return { label: 'test' }
        },
      }
      treeNode.tags!.push(tag)
      const record = rt.registry.getComponent(treeNode.id, appId)!
      const id = record.id
      Object.defineProperty(record, 'id', {
        get() {
          if (retired) lateWork++
          return id
        },
      })
    })
    const pause = forceYield(
      retire,
      () =>
        phase === 'walk' ||
        (phase === 'measurement' && visits === 257) ||
        (phase === 'indexing' && serialized === 257),
    )
    expect((await rt.query(query)).nodes).toEqual([])
    expect(pause).toHaveBeenCalledTimes(phase === 'visit' ? 0 : 1)
    expect(lateWork).toBe(0)
    expect(rt.components.isVisible(appId, childId)).toBe(false)
    if (phase === 'walk') expect({ reads, visits }).toEqual({ reads: 64, visits: 0 })
    if (phase === 'visit') expect({ visits, completed }).toEqual({ visits: 1, completed: 1 })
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

it.each(['visit', 'measurement'])(
  'refits an exact RPC budget when the version grows from 9 to 10 during %s',
  async (phase) => {
    const time = 1700000000000
    vi.spyOn(Date, 'now').mockReturnValue(time)
    const measuring = phase === 'measurement'
    const { app, instances } = measuring
      ? createComponentTreeFixture(194, { branching: 192 })
      : createComponentTreeFixture(8)
    const rt = setup(app)
    if (measuring) rt.budget.components.maxInitialDepth = 1
    const server = createDevtoolsRpcServer(rt)
    const [page, panel] = createRpcChannelPair()
    const connection = server.attach(page)
    const client = createDevtoolsRpcClient({ channel: panel })
    cleanup.push(() => {
      client.dispose()
      connection.dispose()
      server.dispose()
    })

    for (let i = 0; i < 6; i++) await rt.query(query)
    const base = await rt.query(query)
    expect(base.version).toBe(8)
    const limit = measureRuntimeMessageBytes(base)
    expect(limit).toBeGreaterThan(1024)
    expect(measureRuntimeMessageBytes({ ...base, version: 9 })).toBe(limit)
    expect(measureRuntimeMessageBytes({ ...base, version: 10 })).toBe(limit + 1)
    rt.budget.transport.maxMessageBytes = limit
    // A paged descendant is visible to the panel but outside the new walk.
    if (measuring)
      await rt.query({ type: 'components:treeChildren', appId, payload: { componentId: childId } })
    const reads = vi.spyOn(rt.registry, 'ensureComponent')
    const update = async () => {
      rt.dispatch({
        type: 'component:update',
        appId,
        instance: instances[measuring ? 193 : 1]!,
        parent: measuring ? instances[1] : app._instance,
        time: time + 1,
      })
      await rt.scheduler.flush()
      expect(rt.components.getVersion(appId)).toBe(9)
    }
    const visited = new Set<object>()
    rt.setPluginHookRunner(async (_, payload) => {
      const { componentInstance } = payload as Visit
      expect(visited.has(componentInstance)).toBe(false)
      visited.add(componentInstance)
      if (!measuring && componentInstance === app._instance) await update()
    })
    const pause = measuring ? forceYield(update, () => visited.size === 193) : undefined
    const result = await client.query(query)
    if (pause) expect(pause).toHaveBeenCalledOnce()
    expect(reads.mock.calls.filter(([, instance]) => instance === app._instance)).toHaveLength(1)
    expect(visited.size).toBe(measuring ? 193 : 8)
    expect(result.version).toBe(10)
    expect(result.truncated).toBe(true)
    expect(result.nodes).toHaveLength(1)
    expect(measureRuntimeMessageBytes(result)).toBeLessThanOrEqual(limit)
  },
)

it('keeps a page published while another panel is indexing a shallower snapshot', async () => {
  const { app, instances } = createComponentTreeFixture(258, { branching: 256 })
  const rt = setup(app)
  rt.budget.components.maxInitialDepth = 1
  await rt.query(query)
  const leaf = instances[257]!
  const leafId = 'app:0:257'
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let serialized = 0
  rt.setPluginHookRunner(async (_, payload) => {
    const { componentInstance, treeNode } = payload as Visit
    if (componentInstance === leaf) {
      enter()
      await gate
      treeNode.tags!.push({ label: 'paged' })
      return
    }
    const tag = {
      label: 'snapshot',
      toJSON() {
        serialized++
        return { label: 'snapshot' }
      },
    }
    treeNode.tags!.push(tag)
  })
  const page = rt.query({
    type: 'components:treeChildren',
    appId,
    payload: { componentId: childId },
  })
  await entered
  // The deeper branch of the first child has already been indexed when the slice yields.
  const pause = forceYield(
    async () => {
      release()
      await page
    },
    () => serialized === 257,
  )
  const shallow = await rt.query(query)
  expect(pause).toHaveBeenCalledOnce()
  expect(shallow.nodes).toHaveLength(257)
  expect((await page).nodes[0]).toMatchObject({ id: leafId, tags: [{ label: 'paged' }] })
  const visible = rt.components.isVisible(appId, leafId)
  const removed: string[] = []
  rt.subscribe('components:treePatched', (e) => {
    for (const patch of e.patches) if (patch.op === 'remove') removed.push(patch.id)
  })
  instances[1]!.subTree.children.pop()
  rt.dispatch({ type: 'component:remove', appId, instance: leaf, time: 2 })
  expect({ visible, removed }).toEqual({ visible: true, removed: [leafId] })
})

it('returns nodes already published when a page is cancelled during a visitor', async () => {
  const { app, instances } = createComponentTreeFixture(260, { branching: 259 })
  const rt = setup(app)
  rt.budget.components.maxInitialDepth = 0
  await rt.query(query)
  vi.spyOn(performance, 'now').mockReturnValue(0)
  const read = (cursor?: string) =>
    rt.query({ type: 'components:treeChildren', appId, payload: { componentId: rootId, cursor } })
  const first = await read()
  expect(first.nodes).toHaveLength(256)
  rt.setPluginHookRunner(async (_, payload) => {
    if ((payload as Visit).componentInstance === instances[258]) {
      await Promise.resolve()
      rt.components.cancelChildrenPage(appId, first.cursor!)
    }
  })
  const aborted = await read(first.cursor)
  expect(aborted.cursor).toBeUndefined()
  expect(aborted.nodes.map((n) => n.id)).toEqual(['app:0:257'])
  expect(rt.components.isVisible(appId, 'app:0:257')).toBe(true)
  expect(rt.components.isVisible(appId, 'app:0:258')).toBe(false)
})

it('decorates a children page beyond the initial depth without byte truncation', async () => {
  const { app } = createComponentTreeFixture(2)
  const rt = setup(app)
  rt.budget.components.maxInitialDepth = 0
  rt.setPluginHookRunner(async (_, payload) => {
    await Promise.resolve()
    const { treeNode } = payload as Visit
    treeNode.tags!.push({ label: 'page tag' })
  })
  const initial = await rt.query(query)
  expect(initial.truncated).toBeUndefined()
  const page = await rt.query({
    type: 'components:treeChildren',
    appId,
    payload: { componentId: rootId },
  })
  expect(page.nodes[0]?.tags).toEqual([{ label: 'page tag' }])
})

it('refreshes a renamed child across a byte boundary without skipping or repeating rows', async () => {
  const { app, instances } = createComponentTreeFixture(4)
  const rt = setup(app)
  rt.budget.components.maxInitialDepth = 0
  await rt.query(query)
  rt.budget.transport.maxMessageBytes = 1024
  vi.spyOn(performance, 'now').mockReturnValue(0)
  // The visitor can run again for a row that did not fit. Only the returned rows must be unique.
  rt.setPluginHookRunner(async (_, payload) => {
    const { treeNode } = payload as Visit
    treeNode.tags!.push({ label: 'x'.repeat(300) })
  })
  const read = (cursor?: string) =>
    rt.query({ type: 'components:treeChildren', appId, payload: { componentId: rootId, cursor } })
  const first = await read()
  instances[2]!.type.name = 'Renamed'
  const second = await read(first.cursor)
  const last = await read(second.cursor)
  expect(second.nodes[0]?.name).toBe('Renamed')
  expect([first, second, last].flatMap((page) => page.nodes.map((node) => node.id))).toEqual([
    childId,
    'app:0:2',
    'app:0:3',
  ])
})

it('continues reading after 30 seconds when each visitor makes progress', async () => {
  const { app } = createComponentTreeFixture(3)
  const rt = setup(app)
  rt.budget.components.maxInitialDepth = 0
  await rt.query(query)
  let time = 0
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  vi.spyOn(performance, 'now').mockImplementation(() => time)
  const read = (cursor?: string) =>
    rt.query({ type: 'components:treeChildren', appId, payload: { componentId: rootId, cursor } })
  rt.setPluginHookRunner(async () => {
    time += 20_000
  })
  const first = await read()
  expect(first.nodes.map((n) => n.id)).toEqual([childId])
  expect(first.cursor).toBeDefined()
  // More than 30 seconds since the request, only 15 since the first visitor finished.
  time += 15_000
  const rest = await read(first.cursor)
  expect(rest.nodes.map((n) => n.id)).toEqual(['app:0:2'])
  expect(rest.cursor).toBeUndefined()
})

it('expires a visitor stalled on one node and ignores its late result', async () => {
  const { app } = createComponentTreeFixture(3)
  const rt = setup(app)
  rt.budget.components.maxInitialDepth = 0
  await rt.query(query)
  let time = 0
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  vi.spyOn(performance, 'now').mockImplementation(() => time)
  const read = (componentId: string, cursor?: string) =>
    rt.query({ type: 'components:treeChildren', appId, payload: { componentId, cursor } })
  rt.setPluginHookRunner(async (_, payload) => {
    if ((payload as Visit).treeNode.id === childId) {
      time += 5
      return
    }
    time += 31_000
    // Another branch triggers the sweep while this visitor is still pending.
    await read(childId)
  })
  const first = await read(rootId)
  expect(first.cursor).toBeDefined()
  const late = await read(rootId, first.cursor)
  expect(late).toEqual({ nodes: [] })
  expect(rt.components.isVisible(appId, 'app:0:2')).toBe(false)
  await expect(read(rootId, first.cursor)).rejects.toThrow('Component expansion expired')
})

it('reclaims all 32 slots held by stalled first pages on the next expansion', async () => {
  const { app } = createComponentTreeFixture(2)
  const rt = setup(app)
  rt.budget.components.maxInitialDepth = 0
  await rt.query(query)
  let time = 0
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  rt.setPluginHookRunner(() => gate)
  const read = () =>
    rt.query({ type: 'components:treeChildren', appId, payload: { componentId: rootId } })
  const blocked = Array.from({ length: 32 }, () => read())
  try {
    await expect(read()).rejects.toThrow('Too many pending component expansions')
    time = 31_000
    rt.setPluginHookRunner(async () => {})
    const fresh = await read()
    expect(fresh.nodes.map((node) => node.id)).toEqual([childId])
  } finally {
    release()
    await Promise.all(blocked)
  }
})
