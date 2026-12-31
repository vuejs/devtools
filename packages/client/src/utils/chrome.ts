interface ChromeDevtoolsThemeEvent {
  addListener?: (listener: (themeName: string) => void) => void
  removeListener?: (listener: (themeName: string) => void) => void
}

export interface ChromeDevtoolsPanelsApi {
  themeName?: string
  onThemeChanged?: ChromeDevtoolsThemeEvent
}

interface ChromeInspectedWindowApi {
  tabId?: number
  reload?: () => void
}

interface ChromeExtensionGlobal {
  chrome?: {
    devtools?: {
      panels?: ChromeDevtoolsPanelsApi
      inspectedWindow?: ChromeInspectedWindowApi
    }
    runtime?: {
      sendMessage?: (message: unknown, callback?: () => void) => void
    }
  }
}

export function getChromeDevtoolsPanels(): ChromeDevtoolsPanelsApi | undefined {
  return (globalThis as ChromeExtensionGlobal).chrome?.devtools?.panels
}

export function canReloadChromeInspectedTab(): boolean {
  return (
    typeof (globalThis as ChromeExtensionGlobal).chrome?.devtools?.inspectedWindow?.reload ===
    'function'
  )
}

export function reloadChromeInspectedTab(): boolean {
  const reload = (globalThis as ChromeExtensionGlobal).chrome?.devtools?.inspectedWindow?.reload
  if (typeof reload !== 'function') return false
  reload()
  return true
}

export function requestChromeTabDetection(): boolean {
  const chromeApi = (globalThis as ChromeExtensionGlobal).chrome
  const tabId = chromeApi?.devtools?.inspectedWindow?.tabId
  const sendMessage = chromeApi?.runtime?.sendMessage
  if (typeof tabId !== 'number' || typeof sendMessage !== 'function') return false

  sendMessage({
    source: 'vue-devtools:chrome',
    tabId,
    type: 'vue-devtools:detection-query',
  })
  return true
}
