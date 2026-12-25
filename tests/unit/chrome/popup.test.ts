// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import type { VueDevtoolsDetectionPayload } from '../../../packages/chrome/src/shared/detection'
import {
  renderPopup,
  resolvePopupShortcut,
  resolvePopupViewModel,
} from '../../../packages/chrome/src/popup/index'

function payload(
  overrides: Partial<VueDevtoolsDetectionPayload> = {},
): VueDevtoolsDetectionPayload {
  return {
    appCount: 0,
    devtoolsEnabled: false,
    installed: true,
    nuxtDetected: false,
    vitePluginDetected: false,
    vitePressDetected: false,
    vueDetected: false,
    ...overrides,
  }
}

describe('Chrome extension popup', () => {
  it('resolves OS-aware DevTools shortcut', () => {
    expect(resolvePopupShortcut('MacIntel')).toBe('⌥⌘I')
    expect(resolvePopupShortcut('Linux x86_64')).toBe('Ctrl+Shift+I')
  })

  it('formats enabled multi-app Nuxt state', () => {
    const model = resolvePopupViewModel(
      payload({ appCount: 2, devtoolsEnabled: true, nuxtDetected: true, vueDetected: true }),
      { platform: 'macOS' },
    )

    expect(model).toEqual({
      iconPath: '../../icons/128.nuxt.png',
      meta: 'Nuxt',
      metaTone: 'muted',
      shortcut: '⌥⌘I',
      status: 'enabled',
      title: '2 apps detected',
    })
  })

  it('formats disabled production state', () => {
    const model = resolvePopupViewModel(
      payload({ appCount: 0, devtoolsEnabled: false, vitePressDetected: true, vueDetected: true }),
    )

    expect(model).toEqual({
      framework: 'VitePress',
      iconPath: '../../icons/128.vitepress.png',
      meta: 'Disabled',
      metaTone: 'warn',
      status: 'disabled',
      title: 'App detected',
    })
  })

  it('renders not-found state with Check again action', () => {
    const root = document.createElement('main')
    const onCheckAgain = vi.fn()

    renderPopup(root, resolvePopupViewModel(undefined), { onCheckAgain })

    expect(root.textContent).toContain('No app detected')
    expect(root.textContent).toContain('Allow file URL access for file:// pages.')

    const button = root.querySelector('button')
    expect(button?.textContent).toBe('Check again')
    button?.click()
    expect(onCheckAgain).toHaveBeenCalledTimes(1)
  })
})
