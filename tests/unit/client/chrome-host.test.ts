// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import { useDevtoolsColorMode } from '../../../packages/client/src/composables/color-mode'
import DockingPanel from '../../../packages/client/src/components/nav/DockingPanel.vue'

describe('Chrome DevTools host ergonomics', () => {
  afterEach(() => {
    window.localStorage.clear()
    document.documentElement.classList.remove('dark', 'light')
    vi.unstubAllGlobals()
  })

  it('syncs color mode with chrome.devtools.panels.themeName and onThemeChanged', async () => {
    let listener: ((themeName: string) => void) | undefined
    const panels = {
      themeName: 'dark',
      onThemeChanged: {
        addListener: vi.fn((fn: (themeName: string) => void) => {
          listener = fn
        }),
        removeListener: vi.fn(),
      },
    }

    vi.stubGlobal('chrome', { devtools: { panels } })

    const Harness = defineComponent({
      setup() {
        const { dark } = useDevtoolsColorMode()
        return () => h('div', dark.value ? 'dark' : 'light')
      },
    })

    const wrapper = mount(Harness)
    await nextTick()
    expect(wrapper.text()).toBe('dark')
    expect(document.documentElement.classList.contains('dark')).toBe(true)

    panels.themeName = 'default'
    listener?.('default')
    await nextTick()
    expect(wrapper.text()).toBe('light')
    expect(document.documentElement.classList.contains('light')).toBe(true)

    wrapper.unmount()
    expect(panels.onThemeChanged.removeListener).toHaveBeenCalledWith(listener)
  })

  it('splits Reload Tab and Reload Panel in Chrome DevTools host', async () => {
    const reload = vi.fn()
    vi.stubGlobal('chrome', {
      devtools: {
        inspectedWindow: { reload },
      },
    })

    const wrapper = mount(DockingPanel, {
      global: {
        stubs: {
          RouterLink: { template: '<a><slot /></a>' },
        },
      },
    })

    const buttons = wrapper.findAll('button')
    const reloadTabButton = buttons.find((button) => button.text().includes('Reload Tab'))
    const reloadPanelButton = buttons.find((button) => button.text().includes('Reload Panel'))

    expect(reloadTabButton).toBeDefined()
    expect(reloadPanelButton).toBeDefined()
    expect(wrapper.text()).not.toContain('Refresh Page')

    await reloadTabButton!.trigger('click')
    expect(reload).toHaveBeenCalledTimes(1)

    wrapper.unmount()
  })
})
