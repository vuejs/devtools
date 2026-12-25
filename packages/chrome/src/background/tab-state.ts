import type { VueDevtoolsDetectionPayload } from '../shared/detection'

const BADGE_COLOR_ENABLED = '#00895d'
const BADGE_COLOR_DISABLED = '#d97706'
const BADGE_TEXT_COLOR = '#ffffff'
const POPUP_PATH = 'app/popups/popup.html'

const tabDetectionStates = new Map<number, Map<number, VueDevtoolsDetectionPayload>>()

export function updateTabDetectionState(
  tabId: number,
  frameId: number,
  payload: VueDevtoolsDetectionPayload,
): void {
  const frames = tabDetectionStates.get(tabId) ?? new Map<number, VueDevtoolsDetectionPayload>()
  tabDetectionStates.set(tabId, frames)
  frames.set(frameId, payload)

  applyTabDetectionState(tabId, mergeDetectionPayloads([...frames.values()]))
}

export function resetTabDetectionState(tabId: number): void {
  tabDetectionStates.delete(tabId)
  // setIcon/setPopup/setBadgeText survive navigation. PDF and XML never re-publish
  // detection, so the previous Vue icon and badge would stay up after reset.
  setAction(tabId, {
    badgeText: '',
    gray: true,
  })
}

export function clearTabDetectionState(tabId: number): void {
  tabDetectionStates.delete(tabId)
}

export function getMergedTabDetectionState(tabId: number): VueDevtoolsDetectionPayload | undefined {
  const frames = tabDetectionStates.get(tabId)
  if (!frames?.size) return
  return mergeDetectionPayloads([...frames.values()])
}

export function mergeDetectionPayloads(
  payloads: VueDevtoolsDetectionPayload[],
): VueDevtoolsDetectionPayload {
  return {
    appCount: payloads.reduce((sum, payload) => sum + payload.appCount, 0),
    devtoolsEnabled: payloads.some((payload) => payload.devtoolsEnabled),
    installed: payloads.some((payload) => payload.installed),
    nuxtDetected: payloads.some((payload) => payload.nuxtDetected),
    vitePluginDetected: payloads.some((payload) => payload.vitePluginDetected),
    vitePressDetected: payloads.some((payload) => payload.vitePressDetected),
    vueDetected: payloads.some((payload) => payload.vueDetected),
  }
}

function applyTabDetectionState(tabId: number, payload: VueDevtoolsDetectionPayload): void {
  if (!payload.vueDetected) {
    setAction(tabId, {
      badgeText: '',
      gray: true,
    })
    return
  }

  if (!payload.devtoolsEnabled) {
    setAction(tabId, {
      badgeColor: BADGE_COLOR_DISABLED,
      badgeText: '!',
      iconSuffix: getIconSuffix(payload),
    })
    return
  }

  setAction(tabId, {
    badgeColor: payload.appCount > 1 ? BADGE_COLOR_ENABLED : undefined,
    badgeText: payload.appCount > 1 ? String(payload.appCount) : '',
    iconSuffix: getIconSuffix(payload),
  })
}

function setAction(
  tabId: number,
  options: {
    badgeColor?: string
    badgeText: string
    gray?: boolean
    iconSuffix?: string
  },
): void {
  const suffix = options.gray ? '-gray' : (options.iconSuffix ?? '')

  void chrome.action.setIcon({
    path: {
      16: chrome.runtime.getURL(`icons/16${suffix}.png`),
      48: chrome.runtime.getURL(`icons/48${suffix}.png`),
      128: chrome.runtime.getURL(`icons/128${suffix}.png`),
    },
    tabId,
  })
  void chrome.action.setPopup({
    popup: chrome.runtime.getURL(POPUP_PATH),
    tabId,
  })
  void chrome.action.setBadgeText?.({
    tabId,
    text: options.badgeText,
  })
  if (options.badgeColor) {
    void chrome.action.setBadgeBackgroundColor?.({
      color: options.badgeColor,
      tabId,
    })
    void chrome.action.setBadgeTextColor?.({
      color: BADGE_TEXT_COLOR,
      tabId,
    })
  }
}

function getIconSuffix(payload: VueDevtoolsDetectionPayload): string {
  if (payload.nuxtDetected) return '.nuxt'
  if (payload.vitePressDetected) return '.vitepress'
  return ''
}
