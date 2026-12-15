// @vitest-environment happy-dom
import { expect, it, vi, onTestFinished } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createDevtoolsKit, type DevtoolsKit } from '../../../packages/kit/src/kit'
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
import { toggleFavoriteComponent } from '../../../packages/client/src/composables/component-tree-preferences'
import Components from '../../../packages/client/src/pages/components.vue'

let rpc: DevtoolsRpcClient
vi.mock('@vue/devtools-kit/client', async (actual) => ({
  ...(await actual()),
  connectDevtoolsClient: () => rpc,
}))

it.each([
  'is:favorite',
  'tag:suspense',
  'suspense',
  'FixtureComponent1024',
  'Fixture file:1024 tag:"suspense fallback" is:favorite -tag:default',
  'tag:plugin-tip',
  'plugin-label',
  'FixtureComponent102 -tag:plugin-hidden',
])('loads the path to an unlisted component matching %s', async (filter) => {
  const plugin = filter.includes('plugin')
  const kit = createDevtoolsKit({
    target: { name: 'Fixture' },
    // With a visitor the initial tree is bounded by bytes, not the node budget.
    budget: plugin ? { transport: { maxMessageBytes: 64 * 1024 } } : {},
  })
  const { app, instances } = createComponentTreeFixture(1026, { branching: 1025 })
  const target = instances[1024]!
  // A broad first term hits over 100 siblings before the parent of the only
  // match. Loading the root page alone must not make the combination pass.
  const nested = filter.includes('file:')
  if (nested) {
    app._instance.subTree.children.splice(1023, 1)
    target.parent = instances[1023]!
  }
  Object.assign(target.parent!.subTree.children, {
    [nested ? 0 : 1023]: { suspense: { activeBranch: { component: target }, isInFallback: true } },
  })
  kit.runtime.dispatch({ type: 'app:init', app, version: '3.5.47', vueTypes: {}, time: 1 })
  if (plugin) {
    await kit.plugins.register({ id: 'test-tags', app }, (api) => {
      api.on.visitComponentTree(async ({ treeNode, componentInstance }) => {
        const node = treeNode as { tags: { label: string; tooltip?: string }[] }
        if (componentInstance === app._instance) return
        if (componentInstance !== target) {
          node.tags.push({ label: 'plugin-hidden' })
          return
        }
        await Promise.resolve()
        node.tags.push({ label: 'Plugin-Label', tooltip: 'Plugin-Tip' })
      })
    })
  }
  toggleFavoriteComponent('app:0:Fixture App', { name: target.type.name, file: target.type.__file })
  const { client, wrapper } = await openPanel(kit)
  try {
    expect(client.componentTreeTruncated.value).toBe(true)
    expect(client.components.value).toHaveLength(1)
    await wrapper.get('input[type="search"]').setValue(filter)
    await vi.waitFor(() => {
      expect(client.error.value).toBeUndefined()
      expect(wrapper.get('[role="tree"]').text()).toContain(target.type.name)
    })
    expect(wrapper.get('[aria-level="1"]').attributes('aria-expanded')).toBe('true')
    if (nested) expect(wrapper.get('[aria-level="2"]').attributes('aria-expanded')).toBe('true')
    const row = wrapper.get(nested ? '[aria-level="3"]' : '[aria-level="2"]')
    expect(row.text()).toContain(target.type.name)
    expect(wrapper.findAll('[aria-level="2"]')).toHaveLength(1)
    await row.trigger('click')
    expect(client.selectedComponentId.value).toBe('app:0:1024')
  } finally {
    wrapper.unmount()
  }
})

it('keeps filtering local when the snapshot is complete', async () => {
  const kit = createDevtoolsKit({ target: { name: 'Fixture' } })
  const { app, instances } = createComponentTreeFixture(3)
  kit.runtime.dispatch({ type: 'app:init', app, version: '3.5.47', vueTypes: {}, time: 1 })
  const target = instances[2]!
  toggleFavoriteComponent('app:0:Fixture App', { name: target.type.name, file: target.type.__file })
  const { client, wrapper } = await openPanel(kit)
  const search = vi.spyOn(kit.runtime.components, 'search')
  try {
    expect(client.componentTreeTruncated.value).toBe(false)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await wrapper.get('input[type="search"]').setValue('is:favorite -tag:suspense')
    await vi.advanceTimersByTimeAsync(250)
    expect(wrapper.get('[aria-level="2"]').text()).toContain(target.type.name)
    expect(search).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
    wrapper.unmount()
  }
})

async function openPanel(kit: DevtoolsKit) {
  const [server, channel] = createRpcChannelPair()
  kit.rpc.attach(server)
  rpc = createDevtoolsRpcClient({ channel })
  const client = useDevtoolsClient()
  onTestFinished(async () => {
    stopDevtoolsClient()
    await kit.dispose()
    client.components.value = []
    localStorage.clear()
  })
  await client.refreshData()
  await flushPromises()
  const slot = { template: '<div><slot /></div>' }
  const wrapper = mount(Components, {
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
  return { client, wrapper }
}
