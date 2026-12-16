// @vitest-environment happy-dom

import type { App } from 'vue'
import type { ComponentTreeNodeSnapshot } from '../../../packages/kit/src/protocol'
import type { InstalledDevtoolsHook } from '../../../packages/kit/src/hook/install'
import type { DevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import {
  createApp,
  defineComponent,
  getCurrentInstance,
  h,
  nextTick,
  ref,
  render,
  setDevtoolsHook,
  type ComponentInternalInstance,
} from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installDevtoolsHook } from '../../../packages/kit/src/hook/install'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createPluginController } from '../../../packages/kit/src/plugin'
import { applyComponentTreePatches } from '../../../packages/client/src/utils/component-tree-patches'

let app: App | undefined
let runtime: DevtoolsRuntime | undefined
let installed: InstalledDevtoolsHook | undefined

afterEach(() => {
  app?.unmount()
  installed?.dispose()
  runtime?.dispose()
  setDevtoolsHook(undefined!, {})
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

// Root and Main are expanded by the initial snapshot; List is visible but collapsed.
async function mountList() {
  runtime = createDevtoolsRuntime({ budget: { components: { updateDebounceMs: 0 } } })
  installed = installDevtoolsHook({ runtime, target: {} })
  vi.stubGlobal('__VUE_DEVTOOLS_GLOBAL_HOOK__', installed.hook)
  setDevtoolsHook(installed.hook as never, globalThis)

  const count = ref(0)
  const cells: ComponentInternalInstance[] = []
  const Cell = defineComponent({
    name: 'Cell',
    emits: ['picked'],
    setup(_, { emit }) {
      cells.push(getCurrentInstance()!)
      return () => h('span', { onClick: () => emit('picked', 1) })
    },
  })
  const Row = defineComponent({ name: 'Row', render: () => h('li', [h(Cell)]) })
  const List = defineComponent({
    name: 'List',
    render: () =>
      h(
        'ul',
        Array.from({ length: count.value }, (_, index) => h(Row, { key: index })),
      ),
  })
  const Main = defineComponent({ name: 'Main', render: () => h('main', [h(List)]) })
  app = createApp({ name: 'Root', render: () => h('div', [h(Main)]) })
  const el = document.createElement('div')
  document.body.append(el)
  app.mount(el)
  await nextTick()

  const appId = runtime.registry.listApps()[0]!.id
  const snapshot = await runtime.query({ type: 'components:treeSnapshot', appId })
  let nodes: ComponentTreeNodeSnapshot[] = snapshot.nodes
  runtime.subscribe('components:treePatched', (event) => {
    nodes = applyComponentTreePatches(nodes, event.patches)
  })
  const list = nodes.find((node) => node.name === 'List')!
  return {
    appId,
    count,
    cells,
    list,
    nodes: () => nodes,
    node: (id: string) => nodes.find((node) => node.id === id),
  }
}

describe('components added outside the expanded tree', () => {
  it('counts children of a collapsed node without recording them', async () => {
    const tree = await mountList()
    tree.count.value = 50
    await nextTick()

    expect(tree.node(tree.list.id)?.childCount).toBe(50)
    expect(tree.nodes().some((node) => node.name === 'Row')).toBe(false)
    for (const cell of tree.cells) expect(runtime!.registry.getComponentId(cell)).toBeUndefined()

    tree.count.value = 20
    await nextTick()
    expect(tree.node(tree.list.id)?.childCount).toBe(20)
  })

  it('loads the same children, with uid-based ids, when the node expands', async () => {
    const tree = await mountList()
    tree.count.value = 30
    await nextTick()

    const rows: ComponentTreeNodeSnapshot[] = []
    let cursor: string | undefined
    do {
      const page = await runtime!.query({
        type: 'components:treeChildren',
        appId: tree.appId,
        payload: { componentId: tree.list.id, cursor },
      })
      rows.push(...page.nodes.filter((node) => node.name === 'Row'))
      cursor = page.cursor
    } while (cursor)
    expect(rows).toHaveLength(30)
    const listInstance = tree.cells[0]!.parent!.parent!
    const rowUids = (listInstance.subTree.children as Array<{ component: { uid: number } }>).map(
      (vnode) => `${tree.appId}:${vnode.component.uid}`,
    )
    expect(rows.map((row) => row.id)).toEqual(rowUids)
    expect(rows.every((row) => row.childCount === 1)).toBe(true)
  })

  it('keeps inserting children of an expanded node', async () => {
    const tree = await mountList()
    runtime!.components.expand(tree.appId, tree.list.id)
    tree.count.value = 10
    await nextTick()
    // Children of an expanded node are recorded after the render, in scheduler slices.
    expect(tree.nodes().some((node) => node.name === 'Row')).toBe(false)
    await runtime!.scheduler.flush()

    const rows = tree.nodes().filter((node) => node.name === 'Row')
    expect(rows).toHaveLength(10)
    expect(rows.every((row) => row.childCount === 1)).toBe(true)
    // Cells sit under collapsed rows, so they are counted but not recorded.
    expect(tree.nodes().some((node) => node.name === 'Cell')).toBe(false)
  })

  it('drops a deferred add when the component unmounts before it runs', async () => {
    const tree = await mountList()
    runtime!.components.expand(tree.appId, tree.list.id)
    tree.count.value = 10
    await nextTick()
    tree.count.value = 4
    await nextTick()
    await runtime!.scheduler.flush()

    expect(tree.nodes().filter((node) => node.name === 'Row')).toHaveLength(4)
    expect(tree.node(tree.list.id)?.childCount).toBe(4)
  })

  it('counts a deferred child once when a new snapshot collapses its parent first', async () => {
    const tree = await mountList()
    runtime!.components.expand(tree.appId, tree.list.id)
    tree.count.value = 5
    await nextTick()
    // A reconnecting panel reloads the tree, which resets expanded nodes.
    const snapshot = await runtime!.query({ type: 'components:treeSnapshot', appId: tree.appId })
    let nodes: ComponentTreeNodeSnapshot[] = snapshot.nodes
    runtime!.subscribe('components:treePatched', (event) => {
      nodes = applyComponentTreePatches(nodes, event.patches)
    })
    await runtime!.scheduler.flush()

    expect(nodes.some((node) => node.name === 'Row')).toBe(false)
    expect(nodes.find((node) => node.id === tree.list.id)?.childCount).toBe(5)
  })

  it.each(['collapsed', 'expanded'] as const)(
    'removes cleared children of a %s node',
    async (mode) => {
      const tree = await mountList()
      if (mode === 'expanded') runtime!.components.expand(tree.appId, tree.list.id)
      tree.count.value = 20
      await nextTick()
      await runtime!.scheduler.flush()
      tree.count.value = 0
      await nextTick()
      await runtime!.scheduler.flush()

      expect(tree.nodes().some((node) => node.name === 'Row' || node.name === 'Cell')).toBe(false)
      expect(tree.node(tree.list.id)?.childCount).toBe(0)
    },
  )

  it('still invalidates the state of an inspected component when it is removed', async () => {
    const tree = await mountList()
    runtime!.components.expand(tree.appId, tree.list.id)
    tree.count.value = 3
    await nextTick()
    await runtime!.scheduler.flush()
    const row = tree.nodes().find((node) => node.name === 'Row')!
    await runtime!.query({
      type: 'components:stateSnapshot',
      appId: tree.appId,
      payload: { componentId: row.id },
    })
    const invalidated: Array<{ componentId?: string; reason?: string }> = []
    runtime!.subscribe('components:stateInvalidated', (event) => invalidated.push(event))
    tree.count.value = 0
    await nextTick()

    expect(invalidated).toEqual([
      expect.objectContaining({ componentId: row.id, reason: 'remove' }),
    ])
  })

  it('lists every mounted instance to plugins, recorded or not', async () => {
    const tree = await mountList()
    tree.count.value = 5
    await nextTick()
    const plugins = createPluginController(runtime!)
    let instances: object[] = []
    await plugins.register({ id: 'test:instances', label: 'Instances', app }, async (api) => {
      instances = await api.getComponentInstances(app!)
    })
    await plugins.activate()
    await vi.waitFor(() => expect(instances.length).toBeGreaterThan(0))

    const names = instances.map((instance) => (instance as { type: { name?: string } }).type.name)
    // Root, Main, List, then five Rows that each hold a Cell.
    expect(names.filter((name) => name === 'Row')).toHaveLength(5)
    expect(names.filter((name) => name === 'Cell')).toHaveLength(5)
    for (const cell of tree.cells) expect(instances).toContain(cell)
    plugins.dispose()
  })

  it('counts every mounted component in the app snapshot', async () => {
    const tree = await mountList()
    tree.count.value = 5
    await nextTick()
    const { apps } = await runtime!.query({ type: 'apps:snapshot' })
    // Root, Main, List, then five Rows that each hold a Cell.
    expect(apps[0]!.componentCount).toBe(13)
  })

  it('lists components mounted outside the root tree in the app context', async () => {
    const tree = await mountList()
    const Modal = defineComponent({ name: 'Modal', render: () => h('dialog') })
    const vnode = h(Modal)
    vnode.appContext = app!._context
    const container = document.createElement('div')
    document.body.append(container)
    render(vnode, container)
    await nextTick()

    const plugins = createPluginController(runtime!)
    let names: Array<string | undefined> = []
    await plugins.register({ id: 'test:detached', label: 'Detached', app }, async (api) => {
      const instances = await api.getComponentInstances(app!)
      names = instances.map((instance) => (instance as { type: { name?: string } }).type.name)
    })
    await plugins.activate()
    await vi.waitFor(() => expect(names).toContain('Modal'))
    const { apps } = await runtime!.query({ type: 'apps:snapshot' })
    expect(apps.find((entry: { id: string }) => entry.id === tree.appId)?.componentCount).toBe(4)
    render(null, container)
    plugins.dispose()
  })

  it('dispatches a deferred add to subscribers before its remove', async () => {
    const tree = await mountList()
    runtime!.components.expand(tree.appId, tree.list.id)
    const order: string[] = []
    runtime!.subscribe('component:add', () => order.push('add'))
    runtime!.subscribe('component:remove', () => order.push('remove'))
    tree.count.value = 1
    await nextTick()
    tree.count.value = 0
    await nextTick()
    await runtime!.scheduler.flush()

    // Row and Cell each mount and unmount once.
    expect(order.filter((type) => type === 'add')).toHaveLength(2)
    expect(order.indexOf('remove')).toBeGreaterThan(order.lastIndexOf('add'))
  })

  it('resolves names of unrecorded instances that plugins pass in', async () => {
    const tree = await mountList()
    tree.count.value = 2
    await nextTick()
    const cell = tree.cells[0]!
    expect(runtime!.registry.getComponentId(cell)).toBeUndefined()

    await expect(
      runtime!.query({ type: 'components:getName', payload: { instance: cell } }),
    ).resolves.toBe('Cell')
  })

  it('records a collapsed component when update highlighting measures it', async () => {
    const tree = await mountList()
    tree.count.value = 3
    await nextTick()
    await runtime!.command({
      type: 'components:setHighlightUpdates',
      payload: { enabled: true },
    })
    const cell = tree.cells[1]!
    runtime!.dispatch({
      type: 'perf:start',
      appId: tree.appId,
      instance: cell,
      phase: 'patch',
      timestamp: 1,
      time: 1,
    })
    runtime!.dispatch({
      type: 'perf:end',
      appId: tree.appId,
      instance: cell,
      phase: 'patch',
      timestamp: 3,
      time: 3,
    })

    const id = runtime!.registry.getComponentId(cell)
    expect(id).toBe(`${tree.appId}:${cell.uid}`)
    expect(runtime!.registry.getComponent(id!)?.lastUpdateMs).toBe(2)
  })

  it('pairs nested update measures of collapsed components by instance', async () => {
    const tree = await mountList()
    tree.count.value = 2
    await nextTick()
    await runtime!.command({
      type: 'components:setHighlightUpdates',
      payload: { enabled: true },
    })
    const cell = tree.cells[0]!
    const row = cell.parent!
    const measure = (type: 'perf:start' | 'perf:end', instance: object, timestamp: number) =>
      runtime!.dispatch({
        type,
        appId: tree.appId,
        instance,
        phase: 'patch',
        timestamp,
        time: timestamp,
      })
    // A parent's patch contains its child's patch.
    measure('perf:start', row, 1)
    measure('perf:start', cell, 2)
    measure('perf:end', cell, 3)
    measure('perf:end', row, 7)

    expect(runtime!.registry.getComponent(`${tree.appId}:${cell.uid}`)?.lastUpdateMs).toBe(1)
    expect(runtime!.registry.getComponent(`${tree.appId}:${row.uid}`)?.lastUpdateMs).toBe(6)
  })

  it('links a Timeline component event to its collapsed component', async () => {
    const tree = await mountList()
    tree.count.value = 3
    await nextTick()
    await runtime!.command({
      type: 'timeline:setPageOpen',
      payload: { clientId: 'list', revision: 1, open: true },
    })
    const events: unknown[] = []
    runtime!.subscribe('timeline:eventAdded', (event) => events.push(event))

    const cell = tree.cells[2]!
    ;(cell.subTree.el as HTMLElement).click()
    await nextTick()

    expect(JSON.stringify(events)).toContain(`${tree.appId}:${cell.uid}`)
  })
})
