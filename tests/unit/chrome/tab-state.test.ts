import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VueDevtoolsDetectionPayload } from '../../../packages/chrome/src/shared/detection'
import {
  mergeDetectionPayloads,
  resetTabDetectionState,
  updateTabDetectionState,
} from '../../../packages/chrome/src/background/tab-state'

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

describe('Chrome tab detection aggregation', () => {
  it('reports Vue when only a subframe contains an app', () => {
    const merged = mergeDetectionPayloads([
      payload(),
      payload({ appCount: 1, devtoolsEnabled: true, vueDetected: true }),
    ])

    expect(merged.vueDetected).toBe(true)
    expect(merged.devtoolsEnabled).toBe(true)
    expect(merged.appCount).toBe(1)
  })

  it('sums app counts across frames', () => {
    const merged = mergeDetectionPayloads([
      payload({ appCount: 2, devtoolsEnabled: true, vueDetected: true }),
      payload({ appCount: 3, devtoolsEnabled: true, vueDetected: true }),
    ])

    expect(merged.appCount).toBe(5)
  })

  it('keeps framework flags from any frame', () => {
    const merged = mergeDetectionPayloads([
      payload({ nuxtDetected: true, vueDetected: true }),
      payload({ vitePluginDetected: true }),
    ])

    expect(merged.nuxtDetected).toBe(true)
    expect(merged.vitePluginDetected).toBe(true)
  })

  it('stays not-found when no frame detects Vue', () => {
    const merged = mergeDetectionPayloads([payload(), payload()])

    expect(merged.vueDetected).toBe(false)
    expect(merged.devtoolsEnabled).toBe(false)
  })
})

describe('Chrome tab action icon, popup, and badge', () => {
  const setIcon = vi.fn()
  const setPopup = vi.fn()
  const setBadgeText = vi.fn()
  const setBadgeBackgroundColor = vi.fn()
  const setBadgeTextColor = vi.fn()

  function stubChromeAction() {
    vi.stubGlobal('chrome', {
      action: { setBadgeBackgroundColor, setBadgeText, setBadgeTextColor, setIcon, setPopup },
      runtime: { getURL: (path: string) => `chrome-extension://id/${path}` },
    })
  }

  afterEach(() => {
    setIcon.mockClear()
    setPopup.mockClear()
    setBadgeText.mockClear()
    setBadgeBackgroundColor.mockClear()
    setBadgeTextColor.mockClear()
    vi.unstubAllGlobals()
  })

  it('clears the toolbar icon and badge when detection state is reset', () => {
    stubChromeAction()

    updateTabDetectionState(
      7,
      0,
      payload({ appCount: 2, devtoolsEnabled: true, vueDetected: true }),
    )
    setIcon.mockClear()
    setPopup.mockClear()
    setBadgeText.mockClear()

    resetTabDetectionState(7)

    expect(setIcon).toHaveBeenCalledWith(
      expect.objectContaining({
        tabId: 7,
        path: expect.objectContaining({ 16: expect.stringContaining('16-gray.png') }),
      }),
    )
    expect(setPopup).toHaveBeenCalledWith(
      expect.objectContaining({
        tabId: 7,
        popup: expect.stringContaining('app/popups/popup.html'),
      }),
    )
    expect(setBadgeText).toHaveBeenCalledWith({ tabId: 7, text: '' })
  })

  it('shows app count badge when multiple apps are enabled and clears it for a single app', () => {
    stubChromeAction()

    updateTabDetectionState(
      8,
      0,
      payload({ appCount: 1, devtoolsEnabled: true, vueDetected: true }),
    )
    expect(setBadgeText).toHaveBeenLastCalledWith({ tabId: 8, text: '' })

    updateTabDetectionState(
      8,
      1,
      payload({ appCount: 2, devtoolsEnabled: true, vueDetected: true }),
    )
    expect(setBadgeText).toHaveBeenLastCalledWith({ tabId: 8, text: '3' })
    expect(setBadgeBackgroundColor).toHaveBeenLastCalledWith({ color: '#00895d', tabId: 8 })
    expect(setBadgeTextColor).toHaveBeenLastCalledWith({ color: '#ffffff', tabId: 8 })
  })

  it('shows warning badge when Vue is detected with devtools disabled', () => {
    stubChromeAction()

    updateTabDetectionState(
      9,
      0,
      payload({ appCount: 0, devtoolsEnabled: false, vueDetected: true }),
    )

    expect(setBadgeText).toHaveBeenLastCalledWith({ tabId: 9, text: '!' })
    expect(setBadgeBackgroundColor).toHaveBeenLastCalledWith({ color: '#d97706', tabId: 9 })
  })
})
