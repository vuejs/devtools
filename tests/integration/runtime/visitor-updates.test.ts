import { afterEach, expect, it, vi } from 'vitest'
import type { ComponentSnapshot } from '../../../packages/kit/src/runtime/registry'
import type { ComponentTreePatch } from '../../../packages/kit/src/protocol'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createDevtoolsRpcServer } from '../../../packages/kit/src/rpc/server'
import { createDevtoolsRpcClient } from '../../../packages/kit/src/rpc/client'
import { createRpcChannelPair } from '../../helpers/rpc-channel'
import { createComponentTreeFixture } from '../../fixtures/runtime'

const appId = 'app:0'
const id = 'app:0:1'
const query = { type: 'components:treeSnapshot', appId } as const
type Visit = { componentInstance: object; treeNode: ComponentSnapshot }
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop()
})

function setup(count = 4, branching = 1) {
  const runtime = createDevtoolsRuntime({ budget: { components: { updateDebounceMs: 0 } } })
  cleanup.push(() => runtime.dispose())
  const { app, instances } = createComponentTreeFixture(count, { branching })
  runtime.dispatch({ type: 'app:init', app, time: 1, version: '3.5.0', vueTypes: {} })
  const child = instances[1]!
  const batches: ComponentTreePatch[][] = []
  runtime.subscribe('components:treePatched', ({ patches }) => batches.push(patches))
  const update = (time = 2, instance = child) =>
    runtime.dispatch({ type: 'component:update', appId, instance, parent: instance.parent, time })
  return { runtime, app, child, instances, update, batches }
}

it('refreshes the RouterView route label after the native update without waiting on visitors', async () => {
  const { runtime, app, child, update, batches } = setup()
  child.type.name = 'RouterView'
  const view = Object.assign(child, { __vrv_devtools: { name: 'projects', path: '/projects' } })
  const inspect = vi.fn(async (_key: string, payload: unknown) => {
    const { componentInstance, treeNode } = payload as Visit
    if (componentInstance !== view) return
    const info = view.__vrv_devtools
    if (info.path) treeNode.tags!.push({ label: info.name + ': ' + info.path })
  })
  runtime.setPluginHookRunner(
    inspect,
    (key, target) => key === 'visitComponentTree' && target === app,
  )
  const tree = await runtime.query(query)
  expect(tree.nodes[1]?.tags).toEqual([{ label: 'projects: /projects' }])
  inspect.mockClear()
  view.__vrv_devtools = { name: 'performance', path: '/performance' }
  update()
  update(3)
  await vi.waitFor(() =>
    expect(batches).toEqual([
      [{ op: 'update', id, changes: { updatedAt: 3 } }],
      [{ op: 'update', id, changes: { tags: [{ label: 'performance: /performance' }] } }],
    ]),
  )
  expect(inspect).toHaveBeenCalledOnce()
  update(4)
  await vi.waitFor(() =>
    expect(batches[2]).toEqual([{ op: 'update', id, changes: { updatedAt: 4 } }]),
  )
  view.__vrv_devtools.path = ''
  update(5)
  await vi.waitFor(() =>
    expect(JSON.parse(JSON.stringify(batches.slice(3)))).toEqual([
      [{ op: 'update', id, changes: { updatedAt: 5 } }],
      [{ op: 'update', id, changes: { tags: [] } }],
    ]),
  )
})

it.each(['pending', 'render', 'remove', 'pause', 'snapshot'])(
  'keeps visiting other nodes when a plugin never settles (%s)',
  async (mode) => {
    const { runtime, child, update, batches, instances } = setup(3, 2)
    await runtime.query(query)
    let started = 0
    runtime.setPluginHookRunner(async (_, payload) => {
      const { componentInstance, treeNode } = payload as Visit
      if (componentInstance === child && ++started === 1) await new Promise<void>(() => {})
      if (componentInstance === instances[2] && treeNode.updatedAt === 5)
        treeNode.tags!.push({ label: 'sibling' })
    })
    update()
    await vi.waitFor(() => expect(started).toBe(1))
    if (mode === 'render') update(3)
    if (mode === 'remove')
      runtime.dispatch({ type: 'component:remove', appId, instance: child, time: 3 })
    if (mode === 'pause') {
      runtime.setCollectionActive(false, 1)
      runtime.setCollectionActive(true, 1)
    }
    if (mode === 'snapshot') await runtime.query(query)
    update(5, instances[2])
    await vi.waitFor(() =>
      expect(batches.flat()).toContainEqual({
        op: 'update',
        id: 'app:0:2',
        changes: { tags: [{ label: 'sibling' }] },
      }),
    )
    if (mode === 'render') expect(started).toBe(1)
  },
)

it.each(['valid', 'superseded'])(
  'starts hooks in order and checks a late result after another instance publishes (%s)',
  async (mode) => {
    const { runtime, child, update, batches, instances } = setup(3, 2)
    await runtime.query(query)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const started: number[] = []
    runtime.setPluginHookRunner(async (_, payload) => {
      const { treeNode, componentInstance } = payload as Visit
      started.push(treeNode.updatedAt)
      if (componentInstance === child && treeNode.updatedAt === 2) await gate
      treeNode.tags!.push({ label: String(treeNode.updatedAt) })
    })
    const tags = () =>
      batches.flat().flatMap((p) => (p.op === 'update' ? (p.changes.tags ?? []) : []))
    update(2)
    update(3, instances[2])
    try {
      await vi.waitFor(() => expect(tags()).toEqual([{ label: '3' }]))
      if (mode === 'superseded') {
        update(4)
        await runtime.scheduler.flush()
        update(5)
        await runtime.scheduler.flush()
      }
      expect(started).toEqual([2, 3])
    } finally {
      release()
    }
    const latest = mode === 'superseded' ? 5 : 2
    await vi.waitFor(() => expect(tags()).toEqual([{ label: '3' }, { label: String(latest) }]))
    expect(started).toEqual(mode === 'superseded' ? [2, 3, 5] : [2, 3])
  },
)

it('preserves plugin tag additions and removals without masking changed Suspense tags', async () => {
  const { runtime, child, update, batches } = setup()
  const suspense = { suspenseKey: 'suspense default' }
  Object.assign(child, { suspense, type: function Functional() {} })
  runtime.setPluginHookRunner(async (_, payload) => {
    const { componentInstance, treeNode } = payload as Visit
    if (componentInstance !== child) return
    treeNode.tags = treeNode.tags!.filter((tag) => tag.label !== 'functional')
    treeNode.tags.push({ label: 'plugin' })
  })
  const tree = await runtime.query(query)
  expect(tree.nodes[1]?.tags?.map((tag) => tag.label)).toEqual(['suspense default', 'plugin'])
  suspense.suspenseKey = 'suspense fallback'
  update()
  await runtime.scheduler.flush()
  expect(batches.flat()).toContainEqual({
    op: 'update',
    id,
    changes: {
      updatedAt: 2,
      tags: [expect.objectContaining({ label: 'suspense fallback' }), { label: 'plugin' }],
    },
  })
})

it.each(['remove', 'update', 'snapshot', 'pause', 'unmount', 'disconnect', 'dispose'])(
  'drops stale visitor edits after %s',
  async (mode) => {
    const { runtime, app, child, update, batches } = setup()
    await runtime.query(query)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let visits = 0
    runtime.setPluginHookRunner(async (_, payload) => {
      const { treeNode, componentInstance } = payload as Visit
      if (componentInstance !== child) return
      const first = ++visits === 1
      if (first) await gate
      treeNode.tags!.push({ label: first ? 'obsolete' : 'current' })
    })
    update()
    try {
      await vi.waitFor(() => expect(visits).toBe(1))
      if (mode === 'remove')
        runtime.dispatch({ type: 'component:remove', appId, instance: child, time: 3 })
      if (mode === 'update') {
        update(4)
        await vi.waitFor(() =>
          expect(batches.flat()).toContainEqual({ op: 'update', id, changes: { updatedAt: 4 } }),
        )
        expect(visits).toBe(1)
      }
      if (mode === 'snapshot') await runtime.query(query)
      if (mode === 'pause') {
        runtime.setCollectionActive(false, 1)
        runtime.setCollectionActive(true, 1)
      }
      if (mode === 'unmount') runtime.dispatch({ type: 'app:unmount', app, time: 3 })
      if (mode === 'disconnect') runtime.setCollectionActive(false, 0)
      if (mode === 'dispose') runtime.dispose()
    } finally {
      release()
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(JSON.stringify(batches)).not.toContain('obsolete')
    if (mode === 'update') {
      await vi.waitFor(() => expect(JSON.stringify(batches)).toContain('current'))
      expect(visits).toBe(2)
      expect(batches).toEqual([
        [{ op: 'update', id, changes: { updatedAt: 2 } }],
        [{ op: 'update', id, changes: { updatedAt: 4 } }],
        [{ op: 'update', id, changes: { tags: [{ label: 'current' }] } }],
      ])
    }
    if (mode === 'remove') expect(batches.flat()).toContainEqual({ op: 'remove', id })
  },
)

it('skips hidden and unmatched instances even if a state read tracks them', async () => {
  const { runtime, instances, update } = setup()
  const visit = vi.fn(async () => {})
  runtime.setPluginHookRunner(visit, () => false)
  await runtime.query(query)
  update()
  await runtime.scheduler.flush()
  expect(visit).not.toHaveBeenCalled()
  const hidden = instances[3]!
  runtime.registry.ensureComponent(appId, hidden, hidden.parent, 1)
  await runtime.query({
    type: 'components:stateSnapshot',
    appId,
    payload: { componentId: 'app:0:3' },
  })
  visit.mockClear()
  runtime.setPluginHookRunner(visit)
  update(3, hidden)
  await runtime.scheduler.flush()
  expect(visit).not.toHaveBeenCalled()
})

it('sends one visitor result to both panels and no redundant tag patches', async () => {
  const { runtime, child, update } = setup()
  const server = createDevtoolsRpcServer(runtime)
  cleanup.push(() => server.dispose())
  const panels = [0, 1].map(() => {
    const [page, port] = createRpcChannelPair()
    server.attach(page)
    const panel = createDevtoolsRpcClient({ channel: port })
    cleanup.push(() => panel.dispose())
    const patches: ComponentTreePatch[] = []
    panel.onEvent((event) => {
      if (event.type === 'components:treePatched') patches.push(...event.patches!)
    })
    return { panel, patches }
  })
  let label = 'one'
  const visit = vi.fn(async (_: string, payload: unknown) => {
    const { treeNode, componentInstance } = payload as Visit
    if (componentInstance === child) treeNode.tags!.push({ label })
  })
  runtime.setPluginHookRunner(visit)
  for (const { panel } of panels) await panel.query(query)
  visit.mockClear()
  label = 'two'
  update()
  await vi.waitFor(() => {
    for (const { patches } of panels)
      expect(patches).toEqual([{ op: 'update', id, changes: { tags: [{ label: 'two' }] } }])
  })
  expect(visit).toHaveBeenCalledOnce()
  update(3)
  await vi.waitFor(() => expect(visit).toHaveBeenCalledTimes(2))
  for (const { patches } of panels) expect(patches).toHaveLength(1)
})

it('keeps a decorated node intact when a duration patch precedes the debounced render', async () => {
  const { runtime, child, batches, update } = setup()
  runtime.setPluginHookRunner(async (_, payload) => {
    const { componentInstance, treeNode } = payload as Visit
    if (componentInstance === child) treeNode.tags!.push({ label: 'stable' })
  })
  await runtime.query(query)
  runtime.components.includePerfMetrics = true
  const record = runtime.registry.getComponent(id, appId)!
  record.lastUpdateMs = 3
  const duration = runtime.components.touch(record)
  expect(duration?.patches).toEqual([{ op: 'update', id, changes: { lastUpdateMs: 3 } }])
  update(4)
  await runtime.scheduler.flush()
  expect(batches).toEqual([[{ op: 'update', id, changes: { updatedAt: 4 } }]])
})

it('does not stall native updates or deferred adds behind another component visitor', async () => {
  const { runtime, app, child, update, batches } = setup()
  await runtime.query(query)
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const visit = vi.fn(async (_: string, payload: unknown) => {
    if ((payload as Visit).componentInstance === child) await blocked
  })
  runtime.setPluginHookRunner(visit)
  child.type.name = 'Pending'
  update()
  try {
    await vi.waitFor(() => expect(visit).toHaveBeenCalledOnce())
    app._instance.type.name = 'Changed'
    update(3, app._instance)
    const added = { ...child, uid: 9 }
    app._instance.subTree.children.push({ component: added })
    runtime.dispatch({
      type: 'component:add',
      appId,
      instance: added,
      parent: app._instance,
      time: 4,
    })
    await vi.waitFor(
      () => {
        const patches = batches.flat()
        expect(patches.some((p) => p.op === 'update' && p.changes.name === 'Changed')).toBe(true)
        expect(patches.some((p) => p.op === 'insert' && p.node.id === 'app:0:9')).toBe(true)
        expect(patches.some((p) => p.op === 'update' && p.changes.name === 'Pending')).toBe(true)
      },
      { timeout: 500 },
    )
  } finally {
    release()
    await runtime.scheduler.flush()
  }
})

it.each(['expand', 'page', 'same page', 'reveal', 'pause'])(
  'preserves native edits and checks visitor validity after %s',
  async (mode) => {
    const { runtime, child, update, batches } = setup()
    await runtime.query(query)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const visit = vi
      .fn(async (_: string, payload: unknown) => {
        ;(payload as Visit).treeNode.tags!.push({ label: 'paged' })
      })
      .mockImplementationOnce(async (_, payload) => {
        await gate
        ;(payload as Visit).treeNode.tags!.push({ label: 'visible' })
      })
    runtime.setPluginHookRunner(visit)
    child.type.name = 'CurrentName'
    update()
    try {
      await vi.waitFor(() => expect(visit).toHaveBeenCalledOnce())
      const target = mode === 'same page' ? 'app:0:root' : 'app:0:2'
      if (mode === 'expand') runtime.components.expand(appId, target)
      if (mode === 'page' || mode === 'same page') {
        const page = await runtime.query({
          type: 'components:treeChildren',
          appId,
          payload: { componentId: target },
        })
        expect(page.nodes[0]?.tags).toEqual([{ label: 'paged' }])
      }
      if (mode === 'reveal') runtime.components.revealPath(appId, target)
      if (mode === 'pause') {
        runtime.setCollectionActive(false, 1)
        runtime.setCollectionActive(true, 1)
      }
    } finally {
      release()
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(batches.flat()).toContainEqual({
      op: 'update',
      id,
      changes: { name: 'CurrentName', updatedAt: 2 },
    })
    const tagPatch = { op: 'update', id, changes: { tags: [{ label: 'visible' }] } }
    if (mode === 'pause') expect(JSON.stringify(batches)).not.toContain('"label":"visible"')
    else await vi.waitFor(() => expect(batches.flat()).toContainEqual(tagPatch))
  },
)

it('ignores a queued duration patch after highlighting was disabled', async () => {
  const { runtime, child, batches } = setup()
  runtime.setPluginHookRunner(async (_, payload) => {
    const { componentInstance, treeNode } = payload as Visit
    if (componentInstance === child) treeNode.tags!.push({ label: 'stable' })
  })
  await runtime.query(query)
  await runtime.command({ type: 'components:setHighlightUpdates', payload: { enabled: true } })
  runtime.dispatch({
    type: 'perf:start',
    appId,
    instance: child,
    phase: 'patch',
    timestamp: 1,
    time: 2,
  })
  runtime.dispatch({
    type: 'perf:end',
    appId,
    instance: child,
    phase: 'patch',
    timestamp: 3,
    time: 4,
  })
  void runtime.command({ type: 'components:setHighlightUpdates', payload: { enabled: false } })
  await runtime.scheduler.flush()
  expect(batches).toEqual([])
})

it('does not let old visit cleanup retire the replacement visitor', async () => {
  const { runtime, update, batches } = setup()
  await runtime.query(query)
  const finish: (() => void)[] = []
  runtime.setPluginHookRunner(async (_, payload) => {
    const index = finish.length
    await new Promise<void>((resolve) => finish.push(resolve))
    ;(payload as Visit).treeNode.tags!.push({ label: String(index) })
  })
  try {
    update(2)
    await vi.waitFor(() => expect(finish).toHaveLength(1))
    update(3)
    await vi.waitFor(() =>
      expect(batches.flat()).toContainEqual({ op: 'update', id, changes: { updatedAt: 3 } }),
    )
    expect(finish).toHaveLength(1)
    finish[0]!()
    await vi.waitFor(() => expect(finish).toHaveLength(2))
    update(4)
    await vi.waitFor(() =>
      expect(batches.flat()).toContainEqual({ op: 'update', id, changes: { updatedAt: 4 } }),
    )
    expect(finish).toHaveLength(2)
    finish[1]!()
    await vi.waitFor(() => expect(finish).toHaveLength(3))
    finish[2]!()
    await vi.waitFor(() => expect(JSON.stringify(batches)).toContain('"label":"2"'))
    expect(
      batches.flat().flatMap((p) => (p.op === 'update' ? (p.changes.tags ?? []) : [])),
    ).toEqual([{ label: '2' }])
  } finally {
    for (const resolve of finish) resolve()
  }
})

it('visits only the last render queued for an instance before the next slice', async () => {
  const { runtime, update, batches } = setup()
  await runtime.query(query)
  const visited: number[] = []
  runtime.setPluginHookRunner(async (_, payload) => {
    const { treeNode } = payload as Visit
    visited.push(treeNode.updatedAt)
    treeNode.tags!.push({ label: String(treeNode.updatedAt) })
  })
  for (const time of [2, 3, 4]) {
    update(time)
    await runtime.scheduler.flush()
  }
  await vi.waitFor(() => expect(JSON.stringify(batches)).toContain('"label":"4"'))
  expect(visited).toEqual([4])
})

it('visits hooks that settle within the slice serially and publishes a batch of labels on each side of a slice yield', async () => {
  const { runtime, update, instances, batches } = setup(129, 128)
  await runtime.query(query)
  const results = () =>
    batches.filter((batch) => batch.some((p) => p.op === 'update' && p.changes.tags))
  let active = 0,
    maxActive = 0
  const visited: string[] = []
  const pauses: number[] = []
  vi.spyOn(performance, 'now').mockImplementation(() => (visited.length >= 64 ? 5 : 0))
  vi.stubGlobal('scheduler', {
    yield: async () => {
      pauses.push(visited.length)
    },
  })
  runtime.setPluginHookRunner(async (_, payload) => {
    const { treeNode } = payload as Visit
    visited.push(treeNode.id)
    maxActive = Math.max(maxActive, ++active)
    await Promise.resolve()
    treeNode.tags!.push({ label: treeNode.id })
    active--
  })
  for (const child of instances.slice(1)) update(2, child)
  await vi.waitFor(() => expect(results().flat()).toHaveLength(128))
  expect(maxActive).toBe(1)
  expect(pauses).toEqual([64])
  expect(results().map((batch) => batch.length)).toEqual([64, 64])
  expect(visited).toEqual(instances.slice(1).map((child) => 'app:0:' + child.uid))
})

it.each(['visit', 'fit', 'update', 'remove', 'pause', 'disconnect', 'snapshot'])(
  'finishes missing visits after a bounded fallback and retires stale results (%s)',
  async (mode) => {
    const { runtime, child, instances, update, batches } = setup(6, 5)
    runtime.budget.components.maxInitialDepth = 1
    const add = (uid: number) => {
      const instance = { ...child, uid, parent: child, subTree: { children: [] } }
      child.subTree.children.push({ component: instance })
      runtime.dispatch({ type: 'component:add', appId, parent: child, instance, time: uid })
    }
    if (mode === 'fit') {
      const fit = runtime.components.fitSnapshot.bind(runtime.components)
      vi.spyOn(runtime.components, 'fitSnapshot').mockImplementationOnce(
        async (snapshot, limit, draft) => {
          const depth = await fit(snapshot, limit, draft)
          add(20)
          return depth
        },
      )
    }
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const calls: object[] = []
    const target = instances[4]!
    runtime.setPluginHookRunner(async (_, payload) => {
      const { componentInstance, treeNode } = payload as Visit
      calls.push(componentInstance)
      if (calls.length <= 4) add(10 + calls.length)
      if (componentInstance === target) await gate
      treeNode.tags!.push({ label: treeNode.id })
    })
    const tree = await runtime.query(query)
    expect(tree.nodes).toHaveLength(6)
    expect(tree.nodes.filter((node) => node.tags?.length)).toHaveLength(4)
    const labels = () =>
      batches
        .flat()
        .flatMap((patch) =>
          patch.op === 'update' ? (patch.changes.tags ?? []).map((tag) => tag.label) : [],
        )
    try {
      if (mode === 'update') {
        update(30, target)
        await runtime.scheduler.flush()
      }
      await vi.waitFor(() => expect(calls).toContain(target))
      if (mode === 'remove')
        runtime.dispatch({ type: 'component:remove', appId, instance: target, time: 40 })
      if (mode === 'pause' || mode === 'disconnect')
        runtime.setCollectionActive(false, mode === 'pause' ? 1 : 0)
      if (mode === 'snapshot') {
        runtime.setPluginHookRunner(undefined)
        await runtime.query(query)
      }
    } finally {
      release()
    }
    if (['visit', 'fit', 'update'].includes(mode)) {
      await vi.waitFor(() => expect(labels().sort()).toEqual(['app:0:4', 'app:0:5']))
      expect(calls).toHaveLength(6)
      expect(new Set(calls).size).toBe(6)
    } else {
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(labels()).not.toContain('app:0:4')
    }
  },
)

it.each([false, true])(
  'retains paged plugin tags across an update (native tag changed: %s)',
  async (changed) => {
    const { runtime, child, update, batches } = setup()
    const suspense = { suspenseKey: 'suspense default' }
    Object.assign(child, { suspense })
    await runtime.query(query)
    const visit = vi.fn(async (_: string, payload: unknown) => {
      const { treeNode } = payload as Visit
      treeNode.tags!.push({ label: 'plugin' })
    })
    runtime.setPluginHookRunner(visit)
    const page = await runtime.query({
      type: 'components:treeChildren',
      appId,
      payload: { componentId: 'app:0:root' },
    })
    expect(page.nodes[0]?.tags?.map((tag) => tag.label)).toEqual(['suspense default', 'plugin'])
    if (changed) suspense.suspenseKey = 'suspense fallback'
    update(5)
    await vi.waitFor(() => expect(visit).toHaveBeenCalledTimes(2))
    const tags = [expect.objectContaining({ label: 'suspense fallback' }), { label: 'plugin' }]
    expect(batches.flat()).toEqual([
      { op: 'update', id, changes: changed ? { updatedAt: 5, tags } : { updatedAt: 5 } },
    ])
  },
)
