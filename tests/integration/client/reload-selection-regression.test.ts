// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createDevtoolsKit } from '../../../packages/kit/src/kit'
import {
  createDevtoolsRpcClient,
  type DevtoolsRpcClient,
} from '../../../packages/kit/src/rpc/client'
import { createComponentTreeFixture } from '../../fixtures/runtime'
import { createRpcChannelPair } from '../../helpers/rpc-channel'
import {
  useDevtoolsClient,
  stopDevtoolsClient,
} from '../../../packages/client/src/composables/devtools-client'
import {
  persistComponentSelection,
  readStoredComponentSelection,
} from '../../../packages/client/src/composables/component-tree-preferences'
import Components from '../../../packages/client/src/pages/components.vue'
import Graph from '../../../packages/client/src/pages/graph.vue'

let rpc: DevtoolsRpcClient
vi.mock('@vue/devtools-kit/client', async (actual) => ({
  ...(await actual()),
  connectDevtoolsClient: () => rpc,
}))

const client = useDevtoolsClient()
let kit: ReturnType<typeof createDevtoolsKit>
let wrapper: ReturnType<typeof mount>

function connect(app: object) {
  kit = createDevtoolsKit({ target: { name: 'Fixture' } })
  kit.runtime.dispatch({ type: 'app:init', app, version: '3.5.47', vueTypes: {}, time: 1 })
  const [server, channel] = createRpcChannelPair()
  kit.rpc.attach(server)
  rpc = createDevtoolsRpcClient({ channel })
}

function mountPanel(page = Components) {
  const slot = { template: '<div><slot /></div>' }
  wrapper = mount(page, {
    global: {
      directives: { tooltip: {} },
      stubs: {
        Splitpanes: slot,
        Pane: slot,
        InspectorState: true,
        DevtoolsIcon: true,
        RenderCode: true,
        ReactivityGraph: true,
      },
    },
  })
}

afterEach(async () => {
  wrapper.unmount()
  stopDevtoolsClient()
  await kit.dispose()
  client.components.value = []
  await flushPromises()
  localStorage.clear()
})

it.each(['initial', 'deep', 'gone', 'explicit root'])(
  'restores a saved component after reload (%s)',
  async (mode) => {
    const { app, instances } = createComponentTreeFixture(5, { branching: 1 })
    const index = mode === 'initial' || mode === 'explicit root' ? 1 : 4
    const { name, __file: file } = instances[index]!.type
    if (mode === 'gone') instances[3]!.subTree.children = []
    connect(app)
    persistComponentSelection('app:0:Fixture App', '/', { name, file })
    if (mode === 'explicit root') {
      await client.refreshData()
      await flushPromises()
      client.selectComponent('app:0:root')
    }
    mountPanel()
    await client.refreshData()
    await flushPromises()
    if (mode === 'gone' || mode === 'explicit root') {
      expect(client.selectedComponentId.value).toBe('app:0:root')
      return
    }
    await vi.waitFor(() => expect(client.selectedComponentId.value).toBe(`app:0:${index}`))
    expect(wrapper.get('[role="treeitem"][aria-selected="true"]').text()).toContain(name)
  },
)

it('restores a changed deep uid when the panel stays mounted across runtimes', async () => {
  const original = createComponentTreeFixture(5, { branching: 1 })
  connect(original.app)
  const { name, __file: file } = original.instances[4]!.type
  persistComponentSelection('app:0:Fixture App', '/', { name, file })
  mountPanel()
  await client.refreshData()
  await vi.waitFor(() => expect(client.selectedComponentId.value).toBe('app:0:4'))

  stopDevtoolsClient()
  await kit.dispose()
  const next = createComponentTreeFixture(5, { branching: 1 })
  for (const instance of next.instances) instance.uid += 10
  connect(next.app)
  await client.refreshData()
  await vi.waitFor(() => expect(client.selectedComponentId.value).toBe('app:0:14'))
  expect(wrapper.get('[role="treeitem"][aria-selected="true"]').text()).toContain(name)
})

it('restores the saved component when a new runtime reuses the explicitly selected uid', async () => {
  const original = createComponentTreeFixture(3, { branching: 2 })
  connect(original.app)
  mountPanel()
  await client.refreshData()
  await vi.waitFor(() =>
    expect(client.components.value.some((node) => node.id === 'app:0:1')).toBe(true),
  )
  client.selectComponent('app:0:1')
  await flushPromises()
  expect(client.selectedComponentId.value).toBe('app:0:1')

  const next = createComponentTreeFixture(3, { branching: 2 })
  next.instances[1]!.type.name = 'UnrelatedComponent'
  next.instances[1]!.type.__file = '/fixtures/UnrelatedComponent.vue'
  const { name, __file: file } = next.instances[2]!.type
  persistComponentSelection('app:0:Fixture App', '/', { name, file })
  stopDevtoolsClient()
  await kit.dispose()
  connect(next.app)
  await client.refreshData()

  await vi.waitFor(() => expect(client.selectedComponentId.value).toBe('app:0:2'))
  expect(wrapper.get('[role="treeitem"][aria-selected="true"]').text()).toContain(name)
})

it('restores the explicitly selected component after reconnecting to the same runtime', async () => {
  const { app, instances } = createComponentTreeFixture(3, { branching: 2 })
  connect(app)
  mountPanel()
  await client.refreshData()
  await vi.waitFor(() =>
    expect(client.components.value.some((node) => node.id === 'app:0:1')).toBe(true),
  )
  const { name, __file: file } = instances[1]!.type
  await flushPromises()
  const row = wrapper.findAll('[role="treeitem"]').find((node) => node.text().includes(name))
  expect(row).toBeDefined()
  await row!.trigger('click')
  expect(client.selectedComponentId.value).toBe('app:0:1')
  expect(readStoredComponentSelection('app:0:Fixture App', '/')).toBe(JSON.stringify([file, name]))

  stopDevtoolsClient()
  const [server, channel] = createRpcChannelPair()
  kit.rpc.attach(server)
  rpc = createDevtoolsRpcClient({ channel })
  await client.refreshData()

  expect(client.connected.value).toBe(true)
  await vi.waitFor(() => expect(client.selectedComponentId.value).toBe('app:0:1'))
  expect(wrapper.get('[role="treeitem"][aria-selected="true"]').text()).toContain(name)
})

it('restores the component selected in Graph after reconnecting and returning to Components', async () => {
  const { app, instances } = createComponentTreeFixture(3, { branching: 2 })
  connect(app)
  mountPanel()
  await client.refreshData()
  const firstName = instances[1]!.type.name
  const graphName = instances[2]!.type.name
  await vi.waitFor(() =>
    expect(
      wrapper.findAll('[role="treeitem"]').some((node) => node.text().includes(firstName)),
    ).toBe(true),
  )
  await wrapper
    .findAll('[role="treeitem"]')
    .find((node) => node.text().includes(firstName))!
    .trigger('click')
  expect(client.selectedComponentId.value).toBe('app:0:1')

  wrapper.unmount()
  mountPanel(Graph)
  await vi.waitFor(() =>
    expect(
      wrapper.findAll('[role="treeitem"]').some((node) => node.text().includes(graphName)),
    ).toBe(true),
  )
  await wrapper
    .findAll('[role="treeitem"]')
    .find((node) => node.text().includes(graphName))!
    .trigger('click')
  expect(client.selectedComponentId.value).toBe('app:0:2')

  stopDevtoolsClient()
  const [server, channel] = createRpcChannelPair()
  kit.rpc.attach(server)
  rpc = createDevtoolsRpcClient({ channel })
  await client.refreshData()
  wrapper.unmount()
  mountPanel()

  await vi.waitFor(() => expect(client.selectedComponentId.value).toBe('app:0:2'))
  expect(wrapper.get('[role="treeitem"][aria-selected="true"]').text()).toContain(graphName)
})

it('persists a previously unloaded component selected with the Graph page picker', async () => {
  const { app, instances } = createComponentTreeFixture(5, { branching: 1 })
  connect(app)
  mountPanel(Graph)
  await client.refreshData()
  const target = instances[4]!
  const { name, __file: file } = target.type
  expect(client.components.value.some((node) => node.id === 'app:0:4')).toBe(false)

  const element = document.createElement('button')
  Object.assign(element, { __vueParentComponent: target })
  document.body.append(element)
  try {
    await wrapper.get('[aria-label="Select component in the page"]').trigger('click')
    await flushPromises()
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(client.selectedComponentId.value).toBe('app:0:4'))
    expect(client.components.value.find((node) => node.id === 'app:0:4')).toMatchObject({
      name,
      file,
    })
    expect(readStoredComponentSelection('app:0:Fixture App', '/')).toBe(
      JSON.stringify([file, name]),
    )
  } finally {
    element.remove()
  }
})

it('finds the saved file beyond 100 same-name matches', async () => {
  const { app, instances } = createComponentTreeFixture(1026, { branching: 1025 })
  for (const instance of instances.slice(1)) instance.type.name = 'Row'
  const { name, __file: file } = instances[101]!.type
  connect(app)
  persistComponentSelection('app:0:Fixture App', '/', { name, file })
  mountPanel()
  await client.refreshData()
  await vi.waitFor(() => expect(client.selectedComponentId.value).toBe('app:0:101'))
})

it('selects a first-page match before fetching the remaining 5000-row branch', async () => {
  const { app, instances } = createComponentTreeFixture(5001, { branching: 5000 })
  const { name, __file: file } = instances[1]!.type
  connect(app)
  persistComponentSelection('app:0:Fixture App', '/', { name, file })
  const selectedDuringReads: (string | undefined)[] = []
  const read = kit.runtime.components.readChildrenPage.bind(kit.runtime.components)
  vi.spyOn(kit.runtime.components, 'readChildrenPage').mockImplementation((...args) => {
    selectedDuringReads.push(client.selectedComponentId.value)
    return read(...args)
  })
  mountPanel()
  await client.refreshData()
  await vi.waitFor(() => expect(client.selectedComponentId.value).toBe('app:0:1'))
  expect(selectedDuringReads.filter((id) => id !== 'app:0:1')).toHaveLength(1)
  await vi.waitFor(() => expect(client.components.value).toHaveLength(5001))
})
