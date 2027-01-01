// @vitest-environment happy-dom

import { shallowMount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import Timeline from '../../../packages/client/src/pages/timeline.vue'
import { useDevtoolsClient } from '../../../packages/client/src/composables/devtools-client'

vi.mock('../../../packages/client/src/composables/devtools-client', async () => {
  const { ref } = await import('vue')
  const selectedTimelineLayerId = ref('performance')
  const client = {
    apps: ref([]),
    selectedAppId: ref('app:0'),
    selectedTimelineLayerId,
    selectTimelineLayer: (id: string) => (selectedTimelineLayerId.value = id),
    setTimelinePageOpen: vi.fn(),
    isTimelineLayerEnabled: () => true,
    timeline: ref([
      { id: 1, layerId: 'performance', appId: 'app:0', label: 'Render', time: 12, groupId: 1 },
      { id: 2, layerId: 'performance', appId: 'app:1', label: 'Other app', time: 13 },
      { id: 3, layerId: 'keyboard', appId: 'app:0', label: 'Other layer', time: 14 },
    ]),
    timelineLayers: ref([]),
    timelineRecording: ref(false),
  }
  return { useDevtoolsClient: () => client }
})

it('downloads recorded Performance events for the selected app only', async () => {
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:timeline')
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const wrapper = shallowMount(Timeline, {
    global: {
      directives: { tooltip: {} },
      renderStubDefaultSlot: true,
      stubs: { RecycleScroller: { template: '<div />', methods: { scrollToItem: () => {} } } },
    },
  })

  try {
    expect(useDevtoolsClient().setTimelinePageOpen).toHaveBeenCalledWith(true)
    await wrapper.get('button[aria-label="Export performance events as JSON"]').trigger('click')

    const blob = createUrl.mock.calls[0]?.[0] as Blob
    expect(blob.type).toBe('application/json')
    expect(JSON.parse(await blob.text())).toEqual([
      { id: 1, layerId: 'performance', appId: 'app:0', label: 'Render', time: 12, groupId: 1 },
    ])
    const anchor = click.mock.instances[0] as HTMLAnchorElement
    expect(anchor.download).toBe('vue-devtools-performance.json')
    expect(anchor.href).toBe('blob:timeline')
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:timeline'))

    useDevtoolsClient().selectTimelineLayer('keyboard')
    await wrapper.vm.$nextTick()
    expect(wrapper.find('button[aria-label="Export performance events as JSON"]').exists()).toBe(
      false,
    )
  } finally {
    wrapper.unmount()
  }
  expect(useDevtoolsClient().setTimelinePageOpen).toHaveBeenLastCalledWith(false)
})
