// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createDevtoolsKit, type DevtoolsKit } from '../../../packages/kit/src/kit'
import {
  createDevtoolsRpcClient,
  type DevtoolsRpcClient,
} from '../../../packages/kit/src/rpc/client'
import type { ComponentTreePatch } from '../../../packages/kit/src/protocol'
import type { RuntimeBudgetInput } from '../../../packages/kit/src/runtime/budget'
import { createComponentTreeFixture } from '../../fixtures/runtime'
import { createRpcChannelPair } from '../../helpers/rpc-channel'
import {
  useDevtoolsClient,
  stopDevtoolsClient,
} from '../../../packages/client/src/composables/devtools-client'
import Components from '../../../packages/client/src/pages/components.vue'

let kit: DevtoolsKit
let rpc: DevtoolsRpcClient
const client = useDevtoolsClient()
const appId = 'app:0'
const root = 'app:0:root'
const first = 'app:0:1'
vi.mock('@vue/devtools-kit/client', async (actual) => ({
  ...(await actual()),
  connectDevtoolsClient: () => rpc,
}))

function connect() {
  const [server, channel] = createRpcChannelPair()
  kit.rpc.attach(server)
  return createDevtoolsRpcClient({ channel })
}

function wide(children = 1200) {
  return createComponentTreeFixture(children + 1, { branching: children })
}

async function load(fixture = wide(), budget: RuntimeBudgetInput = {}) {
  kit = createDevtoolsKit({ target: { name: 'Fixture' }, budget })
  kit.runtime.dispatch({
    type: 'app:init',
    app: fixture.app,
    version: '3.5.0',
    vueTypes: {},
    time: 1,
  })
  rpc = connect()
  await client.refreshData()
  await flushPromises()
  expect(client.error.value).toBeUndefined()
  expect(kit.runtime.hasPluginHook('visitComponentTree')).toBe(false)
}

afterEach(async () => {
  stopDevtoolsClient()
  await kit.dispose()
  client.components.value = []
  localStorage.clear()
})

function page() {
  const slot = { template: '<div><slot /></div>' }
  return mount(Components, {
    global: {
      directives: { tooltip: {} },
      stubs: {
        Splitpanes: slot,
        Pane: slot,
        InspectorState: true,
        DevtoolsIcon: true,
        RenderCode: true,
      },
    },
  })
}

it('keeps 600 small children in the initial panel tree', async () => {
  await load(wide(600))
  expect(client.components.value.length).toBe(601)
  expect(client.componentTreeTruncated.value).toBe(false)
})

it('finds an unloaded component even when its parent is also missing', async () => {
  await load(createComponentTreeFixture(1202, { branching: 1200 }))
  expect(client.components.value.length).toBe(1)
  const wrapper = page()
  try {
    const filter = 'FixtureComponent1201'
    await wrapper.get('input[type="search"]').setValue(filter)
    await vi.waitFor(() => expect(wrapper.get('[role="tree"]').text()).toContain(filter))
    expect(wrapper.get('[aria-level="2"]').text()).toContain('<FixtureComponent1>')
    expect(wrapper.get('[aria-level="3"]').text()).toContain(filter)
    expect(client.components.value.length).toBe(1202)

    await wrapper.get('[aria-level="3"]').trigger('click')
    expect(client.selectedComponentId.value).toBe('app:0:1201')
    await client.refreshData()
    await flushPromises()
    expect(client.componentTreeTruncated.value).toBe(true)
    expect(client.selectedComponentId.value).toBe('app:0:1201')
    expect(wrapper.get('[aria-level="3"][aria-selected="true"]').text()).toContain(filter)
  } finally {
    wrapper.unmount()
  }
})

it.each(['click', 'keyboard'])('cancels a pending first page and retries via %s', async (input) => {
  await load()
  const wrapper = page()
  const toggle = (key: string) =>
    input === 'click'
      ? wrapper.get('[aria-level="1"] button').trigger('click')
      : wrapper.get('[role="tree"]').trigger('keydown', { key })
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  let requests = 0
  kit.runtime.registerQuery('components:treeChildren', async () => {
    const id = ++requests === 1 ? 'stale' : 'current'
    if (id === 'stale') await blocked
    return { nodes: [{ id, parentId: root, appId, name: id, updatedAt: 1 }] }
  })
  try {
    await flushPromises()
    await toggle('ArrowRight')
    await flushPromises()
    expect.soft(wrapper.get('[aria-level="1"]').attributes('aria-expanded')).toBe('true')
    await toggle('ArrowLeft')
    expect(wrapper.get('[aria-level="1"]').attributes('aria-expanded')).toBe('false')
    await toggle('ArrowRight')
    await flushPromises()
    expect.soft(requests).toBe(2)
    expect.soft(client.components.value.map((node) => node.id)).toEqual([root, 'current'])
    release()
    await flushPromises()
    expect(client.components.value.map((node) => node.id)).toEqual([root, 'current'])
  } finally {
    release()
    wrapper.unmount()
  }
})

it.each(['empty', 'failed'])('allows retry after a first page is %s', async (mode) => {
  await load()
  const wrapper = page()
  let requests = 0
  kit.runtime.registerQuery('components:treeChildren', async () => {
    if (++requests === 1) {
      if (mode === 'failed') throw new Error('Page failed')
      return { nodes: [] }
    }
    return { nodes: [{ id: first, parentId: root, appId, name: 'Child', updatedAt: 1 }] }
  })
  try {
    await wrapper.get('[aria-label="Expand"]').trigger('click')
    await flushPromises()
    await wrapper.get('[aria-label="Expand"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[aria-level="2"]').text()).toContain('Child')
  } finally {
    wrapper.unmount()
  }
})

it('keeps a pending expansion across a live patch before its first page arrives', async () => {
  const fixture = nested(1201)
  const branch = fixture.instances[2]!
  branch.subTree.children = fixture.instances[1]!.subTree.children.splice(1)
  for (const { component } of branch.subTree.children) component.parent = branch
  await load(fixture, { components: { maxInitialDepth: 3 } })
  const wrapper = page()
  let resume!: () => void
  const pending = new Promise<void>((resolve) => {
    resume = resolve
  })
  kit.runtime.registerQuery('components:treeChildren', async () => {
    await pending
    return { nodes: [{ id: 'child', parentId: 'app:0:2', appId, name: 'Child', updatedAt: 1 }] }
  })
  try {
    await wrapper.get('[aria-level="3"] [aria-label="Expand"]').trigger('click')
    await flushPromises()
    kit.runtime.events.dispatch({
      type: 'components:treePatched',
      appId,
      time: 2,
      version: 2,
      patches: [{ op: 'update', id: root, changes: { name: 'Patched' } }],
    })
    await vi.waitFor(() => expect(wrapper.get('[aria-level="1"]').text()).toContain('Patched'))
    resume()
    await flushPromises()
    expect(wrapper.get('[aria-level="3"]').attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('[aria-level="4"]').text()).toContain('Child')
  } finally {
    resume()
    wrapper.unmount()
  }
})

it('searches once per committed truncated snapshot with the same filter', async () => {
  await load()
  const wrapper = page()
  const search = vi.spyOn(kit.runtime.components, 'search')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await wrapper.get('input[type="search"]').setValue('NotMounted')
    await vi.advanceTimersByTimeAsync(200)
    expect(search).toHaveBeenCalledOnce()
    search.mockClear()
    await client.refreshData()
    await vi.advanceTimersByTimeAsync(400)
    expect(search).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
    wrapper.unmount()
  }
})

it('restores a matching branch after apps:changed without retyping the filter', async () => {
  await load()
  const wrapper = page()
  const filter = 'FixtureComponent1200'
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await wrapper.get('input[type="search"]').setValue(filter)
    await vi.advanceTimersByTimeAsync(400)
    expect(wrapper.get('[role="tree"]').text()).toContain(filter)

    kit.runtime.events.dispatch({ type: 'apps:changed', appId, time: 2 })
    await vi.advanceTimersByTimeAsync(50)
    expect(client.components.value.length).toBe(1)
    await vi.advanceTimersByTimeAsync(400)
    expect(wrapper.get('[role="tree"]').text()).toContain(filter)
  } finally {
    vi.useRealTimers()
    wrapper.unmount()
  }
})

it('does not show an empty expanded root after refreshing a truncated tree', async () => {
  await load()
  expect(client.components.value.length).toBe(1)
  const wrapper = page()
  try {
    await wrapper.get('[aria-label="Expand"]').trigger('click')
    await vi.waitFor(() => expect(client.components.value.length).toBe(1201))
    await wrapper.get('[role="treeitem"][aria-level="2"]').trigger('click')
    await flushPromises()
    const selected = client.selectedComponent.value!
    expect(selected.id).toMatch(/^app:0:\d+$/)
    await client.refreshData()
    await flushPromises()
    expect(client.error.value).toBeUndefined()
    expect(client.componentTreeTruncated.value).toBe(true)
    expect(client.selectedComponentId.value).toBe(selected.id)
    expect(wrapper.get('[aria-level="1"]').attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('[aria-level="2"][aria-selected="true"]').text()).toContain(selected.name)
  } finally {
    wrapper.unmount()
  }
})

it('does not re-fetch all previously loaded pages on refresh', async () => {
  await load()
  const wrapper = page()
  try {
    await wrapper.get('[aria-label="Expand"]').trigger('click')
    await vi.waitFor(() => expect(client.components.value.length).toBe(1201))
    const pages = vi.spyOn(kit.runtime.components, 'readChildrenPage')
    await client.refreshData()
    await flushPromises()
    expect(pages).not.toHaveBeenCalled()
    expect(wrapper.get('[aria-level="1"]').attributes('aria-expanded')).toBe('false')
  } finally {
    wrapper.unmount()
  }
})

it('still sends removals to a panel that paged children before another panel requested a limited snapshot', async () => {
  const fixture = wide()
  await load(fixture)
  await client.expandComponentTreeNode(root)
  expect(client.components.value.length).toBe(1201)
  const b = connect()
  try {
    const other = await b.query({
      type: 'components:treeSnapshot',
      appId,
      payload: { maxInitialNodes: 512 },
    })
    expect(other.nodes.length).toBe(1)
    expect(kit.runtime.components.isTrackingChildrenOf(appId, root)).toBe(true)
    const patches: ComponentTreePatch[] = []
    rpc.onEvent((e) => {
      if (e.type === 'components:treePatched') patches.push(...e.patches!)
    })
    const removed = fixture.app._instance.subTree.children.shift()!.component
    kit.runtime.dispatch({ type: 'component:remove', appId, instance: removed, time: 2 })
    await vi.waitFor(() => expect(patches.length).toBeGreaterThan(0))
    expect(patches).toContainEqual({ op: 'remove', id: first })
    expect(client.components.value.some((n) => n.id === first)).toBe(false)
    expect(client.components.value[0]?.childCount).toBe(1199)
  } finally {
    b.dispose()
  }
})

function nested(leaves: number, sibling = false) {
  const size = leaves + 2 + Number(sibling)
  const fixture = createComponentTreeFixture(size, { branching: size })
  const a = fixture.instances[1]!
  a.type.name = 'A'
  a.subTree.children = fixture.app._instance.subTree.children.splice(1, leaves)
  for (const { component } of a.subTree.children) component.parent = a
  if (sibling) fixture.instances.at(-1)!.type.name = 'B'
  return fixture
}

it('keeps initial levels that cannot be paged with a lower expansion depth', async () => {
  await load(nested(1200), { components: { maxInitialDepth: 2, maxExpandedDepth: 1 } })
  expect(client.components.value.length).toBe(1202)
  expect(client.componentTreeTruncated.value).toBe(false)
  kit.runtime.budget.transport.maxMessageBytes = 2048
  const limited = await rpc.query({
    type: 'components:treeSnapshot',
    appId,
    payload: { maxInitialNodes: 512 },
  })
  expect(limited.truncated).toBe(true)
  expect(limited.nodes.length).toBe(2)
})

it('keeps the first level when the 513th node is a shallow sibling', async () => {
  await load(nested(510, true))
  const snapshot = await rpc.query({
    type: 'components:treeSnapshot',
    appId,
    payload: { maxInitialNodes: 512 },
  })
  expect(snapshot.truncated).toBe(true)
  expect(snapshot.nodes.map((node) => node.name)).toEqual(['FixtureRoot', 'A', 'B'])
})
