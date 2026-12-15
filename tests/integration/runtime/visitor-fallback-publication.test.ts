// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture, createKeepAliveFixture } from '../../fixtures/runtime'

const appId = 'app:0'
const rootId = 'app:0:root'
const childId = 'app:0:1'

const query = { type: 'components:treeSnapshot', appId } as const

it.each(['update', 'remove', 'add', 'pause', 'reorder'])(
  'publishes the live fallback tree after %s during an async visitor',
  async (mode) => {
    const rt = createDevtoolsRuntime({ budget: { components: { updateDebounceMs: 0 } } })
    const { app, instances } = createComponentTreeFixture(6)
    const root = app._instance
    const child = instances[1]!
    const container = document.createElement('div')
    if (mode === 'reorder') {
      Object.assign(root.subTree, { el: container })
      for (const row of instances.slice(1)) {
        Object.assign(row.subTree, { el: container.appendChild(document.createElement('i')) })
      }
    }
    try {
      rt.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
      const visits = new Set<object>()
      const updates: object[] = []
      let isSnapshotComplete = false
      const walks = vi.spyOn(rt.registry, 'readSnapshotChildren')
      rt.setPluginHookRunner(async (_, payload) => {
        const instance = (payload as { componentInstance: object }).componentInstance
        await Promise.resolve()
        if (isSnapshotComplete) {
          updates.push(instance)
          return
        }
        expect(visits.has(instance)).toBe(false)
        visits.add(instance)
        // Force two structural retries. Each attempt starts with the next unvisited instance.
        if (visits.size <= 2 || (visits.size === 3 && mode === 'add')) {
          const added = { ...child, uid: 10 + visits.size }
          root.subTree.children.push({ component: added })
          rt.dispatch({ type: 'component:add', appId, instance: added, parent: root, time: 2 })
        } else if (visits.size === 3) {
          if (mode === 'update' || mode === 'reorder') {
            if (mode === 'reorder') {
              root.subTree.children.push(root.subTree.children.shift()!)
              container.appendChild(container.firstChild!)
            }
            root.type.name = 'Updated'
            rt.dispatch({ type: 'component:update', appId, instance: root, time: 3 })
          } else {
            if (mode === 'pause') rt.setCollectionActive(false, 1)
            const removed = root.subTree.children.splice(4, 1)[0]!.component
            Object.assign(removed, { isUnmounted: true })
            rt.dispatch({ type: 'component:remove', appId, instance: removed, time: 4 })
            if (mode === 'pause') rt.setCollectionActive(true, 1)
          }
        }
      })
      const response = await rt.query(query)
      expect(walks.mock.calls.filter(([r]) => r.instance === root)).toHaveLength(2)
      expect
        .soft(response.nodes.map((n) => n.id).sort())
        .toEqual(
          [
            rootId,
            ...root.subTree.children.map(({ component }) => 'app:0:' + component.uid),
          ].sort(),
        )
      if (mode === 'reorder') {
        const ids = response.nodes.map((n) => n.id)
        expect(ids.indexOf('app:0:2')).toBeLessThan(ids.indexOf(childId))
      }
      expect.soft(response.nodes[0]?.name).toBe(root.type.name)
      expect.soft(response.nodes[0]?.childCount).toBe(root.subTree.children.length)
      expect.soft(rt.components.getVersion(appId)).toBe(response.version)
      expect.soft(rt.components.isTrackingChildrenOf(appId, rootId)).toBe(true)
      for (const node of response.nodes)
        expect.soft(rt.components.isVisible(appId, node.id)).toBe(true)
      const patches: string[] = []
      rt.subscribe('components:treePatched', ({ patches: batch }) => {
        for (const patch of batch) {
          if (patch.op === 'update' && patch.id === childId && patch.changes.name === 'After')
            patches.push('update')
          if (patch.op === 'remove' && patch.id === childId) patches.push('remove')
        }
      })
      // Snapshot retries cannot replay visitors. A new visible render gets its own visit.
      isSnapshotComplete = true
      expect(rt.components.isVisible(appId, childId)).toBe(true)
      expect(rt.hasPluginHook('visitComponentTree', app)).toBe(true)
      child.type.name = 'After'
      rt.dispatch({ type: 'component:update', appId, instance: child, parent: root, time: 5 })
      await vi.waitFor(() => expect(updates).toHaveLength(1))
      expect(updates[0]).toBe(child)
      root.subTree.children = root.subTree.children.filter((entry) => entry.component !== child)
      rt.dispatch({ type: 'component:remove', appId, instance: child, time: 6 })
      await rt.scheduler.flush()
      expect.soft(patches).toEqual(['update', 'remove'])
      expect(updates).toHaveLength(1)
    } finally {
      rt.dispose()
    }
  },
)

it.each(['visit', 'fit'])(
  'bounds continuous mounts and keeps plugin edits when the last add happens during %s',
  async (phase) => {
    const rt = createDevtoolsRuntime()
    const { app, instances } = createComponentTreeFixture(2)
    const root = app._instance
    rt.dispatch({ type: 'app:init', app, time: 1, version: '3.5.0', vueTypes: {} })
    const reads = vi.spyOn(rt.registry, 'ensureComponent')
    let visits = 0
    function add(uid: number) {
      const added = { ...instances[1]!, uid }
      root.subTree.children.push({ component: added })
      rt.dispatch({ type: 'component:add', appId, instance: added, parent: root, time: uid })
    }
    const fit = rt.components.fitSnapshot.bind(rt.components)
    const fitting = vi.spyOn(rt.components, 'fitSnapshot')
    if (phase === 'fit') {
      // The first four attempts stop in the visitor. Only attempt 4 reaches fit.
      fitting.mockImplementationOnce(async (snapshot, limit, draft) => {
        const depth = await fit(snapshot, limit, draft)
        add(6)
        return depth
      })
    }
    rt.setPluginHookRunner(async (_, payload) => {
      // Fail promptly on regression instead of leaving a runaway timer chain.
      if (++visits > 4) throw new Error('visitor retry budget exceeded')
      const node = (payload as { treeNode: { name: string } }).treeNode
      node.name += ' (visited)'
      await new Promise((resolve) => setTimeout(resolve, 0))
      add(visits + 1)
      if (visits === 4) {
        const gone = root.subTree.children.shift()!.component
        rt.dispatch({ type: 'component:remove', appId, instance: gone, time: 6 })
      }
    })
    try {
      const snapshot = await rt.query(query)
      expect(visits).toBe(4)
      const duringFit = phase === 'fit'
      expect(reads.mock.calls.filter(([, instance]) => instance === root)).toHaveLength(
        duringFit ? 6 : 5,
      )
      expect(snapshot.nodes.map((n) => n.id)).toEqual([
        rootId,
        'app:0:2',
        'app:0:3',
        'app:0:4',
        'app:0:5',
        ...(duringFit ? ['app:0:6'] : []),
      ])
      expect(snapshot.nodes[0]?.name).toBe('FixtureRoot (visited)')
      expect(snapshot.nodes[1]?.name).toBe('FixtureComponent1 (visited)')
      expect(snapshot.nodes.at(-1)?.name).toBe('FixtureComponent1')
      expect(snapshot.nodes[0]?.childCount).toBe(duringFit ? 5 : 4)
      expect(fitting).toHaveBeenCalledTimes(duringFit ? 2 : 1)
      expect(rt.components.getVersion(appId)).toBe(snapshot.version)
      expect(rt.registry.getComponent(childId, appId)).toBeUndefined()
      expect(rt.components.isVisible(appId, childId)).toBe(false)
      expect(rt.components.isTrackingChildrenOf(appId, rootId)).toBe(true)
      for (const node of snapshot.nodes) {
        expect(rt.registry.getComponent(node.id, appId)).toBeDefined()
        expect(rt.components.isVisible(appId, node.id)).toBe(true)
      }
    } finally {
      rt.dispose()
    }
  },
)

it('does not restart a KeepAlive update with duplicate, hidden or destroyed children', async () => {
  const rt = createDevtoolsRuntime()
  const { app, active, cached } = createKeepAliveFixture()
  const parent = active.parent!
  parent.subTree.children.push({ component: active })
  parent.__v_cache!.set('duplicate', { component: cached })
  parent.__v_cache!.set('hidden', {
    component: {
      ...cached,
      uid: 4,
      type: Object.assign({ ...cached.type }, { devtools: { hide: true } }),
    },
  })
  parent.__v_cache!.set('gone', {
    component: Object.assign({ ...cached, uid: 5 }, { isUnmounted: true }),
  })
  rt.dispatch({ type: 'app:init', app, time: 1, version: '3.5.0', vueTypes: {} })
  const walks = vi.spyOn(rt.registry, 'readSnapshotChildren')
  rt.setPluginHookRunner(async (_, payload) => {
    if ((payload as { componentInstance: object }).componentInstance !== parent) return
    parent.type.name = 'Fresh'
    rt.dispatch({
      type: 'component:update',
      appId,
      instance: parent,
      parent: app._instance,
      time: 2,
    })
  })
  try {
    const result = await rt.query(query)
    expect(walks.mock.calls.filter(([r]) => r.instance === app._instance)).toHaveLength(1)
    expect(result.nodes.map((n) => n.id)).toEqual([rootId, childId, 'app:0:2', 'app:0:3'])
    expect(result.nodes[1]).toMatchObject({ name: 'Fresh', childCount: 2 })
    expect(result.nodes[3]?.inactive).toBe(true)
  } finally {
    rt.dispose()
  }
})

it('keeps a single walk while the root updates every slice and preserves plugin edits', async () => {
  const rt = createDevtoolsRuntime()
  const { app } = createComponentTreeFixture(300, { branching: 299 })
  const root = app._instance
  rt.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
  const reads = vi.spyOn(rt.registry, 'ensureComponent')
  let clock = 0,
    updates = 0
  vi.spyOn(performance, 'now').mockImplementation(() => (clock += 5))
  vi.stubGlobal('scheduler', {
    yield: async () => {
      root.type.name = 'Current' + ++updates
      rt.dispatch({ type: 'component:update', appId, instance: root, time: updates + 1 })
    },
  })
  const visits = new Set<object>()
  rt.setPluginHookRunner(async (_, payload) => {
    const { treeNode, componentInstance } = payload as {
      componentInstance: object
      treeNode: { tags: { label: string }[]; file?: string }
    }
    expect(visits.has(componentInstance)).toBe(false)
    visits.add(componentInstance)
    if (visits.size <= 2)
      rt.dispatch({ type: 'component:update', appId, instance: root, time: visits.size + 1 })
    if (componentInstance !== root) return
    treeNode.tags.push({ label: 'plugin' })
    delete treeNode.file
  })
  try {
    const result = await rt.query(query)
    expect(updates).toBeGreaterThan(2)
    // 300 records in one walk, then one coalesced refresh of the root.
    expect(reads.mock.calls.filter(([, instance]) => instance === root)).toHaveLength(2)
    expect(reads).toHaveBeenCalledTimes(301)
    expect(visits.size).toBe(300)
    expect(result.nodes).toHaveLength(300)
    expect(rt.components.isVisible(appId, childId)).toBe(true)
    expect(result.nodes[0]).toMatchObject({
      name: root.type.name,
      tags: [{ label: 'plugin' }],
      childCount: 299,
    })
    expect(result.nodes[0]?.file).toBeUndefined()
  } finally {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    rt.dispose()
  }
})

it.each([2048, 100000])(
  'tracks a partial page after another panel requests a %i-byte visitor snapshot',
  async (bytes) => {
    const rt = createDevtoolsRuntime({ budget: { transport: { maxMessageBytes: 2048 } } })
    const { app, instances } = createComponentTreeFixture(101, { branching: 100 })
    rt.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
    rt.setCollectionActive(true, 2)
    rt.setPluginHookRunner(async () => {})
    try {
      expect((await rt.query(query)).nodes).toHaveLength(1)
      const page = await rt.query({
        type: 'components:treeChildren',
        appId,
        payload: { componentId: rootId },
      })
      expect(page.nodes[0]?.id).toBe(childId)
      rt.budget.transport.maxMessageBytes = bytes
      const second = await rt.query(query)
      expect(second.nodes).toHaveLength(bytes === 2048 ? 1 : 101)
      expect.soft(rt.components.isVisible(appId, childId)).toBe(true)
      expect.soft(rt.components.isTrackingChildrenOf(appId, rootId)).toBe(true)
      const patches: string[] = []
      rt.subscribe('components:treePatched', (e) => patches.push(...e.patches.map((p) => p.op)))
      app._instance.subTree.children.shift()
      rt.dispatch({ type: 'component:remove', appId, instance: instances[1], time: 2 })
      expect(patches).toEqual(['remove', 'update'])
      expect(second.nodes[0]?.childCount).toBe(99)
    } finally {
      rt.dispose()
    }
  },
)

it('retains paged descendants past a normal visitor depth limit', async () => {
  const rt = createDevtoolsRuntime({ budget: { components: { maxInitialDepth: 1 } } })
  const { app, instances } = createComponentTreeFixture(3, { branching: 1 })
  rt.dispatch({ type: 'app:init', app, time: 1, version: '3.5.0', vueTypes: {} })
  rt.setPluginHookRunner(async () => {})
  try {
    await rt.query(query)
    await rt.query({ type: 'components:treeChildren', appId, payload: { componentId: childId } })
    expect((await rt.query(query)).nodes).toHaveLength(2)
    const removed: string[] = []
    rt.subscribe('components:treePatched', ({ patches }) => {
      for (const patch of patches) if (patch.op === 'remove') removed.push(patch.id)
    })
    instances[1]!.subTree.children.pop()
    rt.dispatch({ type: 'component:remove', appId, instance: instances[2], time: 2 })
    expect(removed).toEqual(['app:0:2'])
  } finally {
    rt.dispose()
  }
})

it('keeps a paged node visible when a late native field change forces a smaller reply', async () => {
  const rt = createDevtoolsRuntime({ budget: { transport: { maxMessageBytes: 2048 } } })
  const { app, instances } = createComponentTreeFixture(4)
  rt.dispatch({ type: 'app:init', app, time: 1, version: '3.5.0', vueTypes: {} })
  rt.setPluginHookRunner(async () => {})
  try {
    const full = await rt.query(query)
    expect(full.nodes.length).toBe(4)
    rt.setPluginHookRunner(async (_, payload) => {
      const { componentInstance } = payload as { componentInstance: object }
      if (componentInstance !== instances[2]) return
      instances[2]!.type.__file = 'x'.repeat(2048)
      rt.dispatch({
        type: 'component:update',
        appId,
        instance: instances[2]!,
        parent: app._instance,
        time: 2,
      })
    })
    const smaller = await rt.query(query)
    expect(smaller.nodes.length).toBe(1)
    expect(smaller.truncated).toBe(true)
    expect(rt.components.isVisible(appId, childId)).toBe(true)
  } finally {
    rt.dispose()
  }
})
