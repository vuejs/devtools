import type { VueDevtoolsDetectionPayload } from '../shared/detection'
import {
  createVueDevtoolsDetectionQueryMessage,
  createVueDevtoolsDetectionRequestMessage,
} from '../shared/detection'

export type PopupStatus = 'enabled' | 'disabled' | 'not-found'

export interface PopupViewModel {
  status: PopupStatus
  iconPath: string
  title: string
  meta?: string
  metaTone?: 'muted' | 'warn'
  framework?: string
  shortcut?: string
}

const PROD_DEVTOOLS_DOCS_URL = 'https://vuejs.org/api/compile-time-flags.html#VUE_PROD_DEVTOOLS'
const RECHECK_DELAY_MS = 250

export function resolvePopupShortcut(platform?: string): string {
  const value = (platform ?? '').toLowerCase()
  return value.includes('mac') ? '⌥⌘I' : 'Ctrl+Shift+I'
}

export function resolvePopupViewModel(
  payload: VueDevtoolsDetectionPayload | undefined,
  options: { platform?: string } = {},
): PopupViewModel {
  if (!payload?.vueDetected) {
    return {
      status: 'not-found',
      iconPath: '../../icons/128-gray.png',
      title: 'No app detected',
    }
  }

  const framework = payload.nuxtDetected
    ? 'Nuxt'
    : payload.vitePressDetected
      ? 'VitePress'
      : undefined
  const iconSuffix = payload.nuxtDetected ? '.nuxt' : payload.vitePressDetected ? '.vitepress' : ''
  const iconPath = `../../icons/128${iconSuffix}.png`

  if (!payload.devtoolsEnabled) {
    return {
      status: 'disabled',
      iconPath,
      title: 'App detected',
      meta: 'Disabled',
      metaTone: 'warn',
      framework: framework ?? 'Production',
    }
  }

  return {
    status: 'enabled',
    iconPath,
    title: payload.appCount > 1 ? `${payload.appCount} apps detected` : 'App detected',
    meta: framework,
    metaTone: 'muted',
    shortcut: resolvePopupShortcut(options.platform),
  }
}

export function renderPopup(
  root: HTMLElement,
  model: PopupViewModel,
  handlers: { onCheckAgain?: () => void } = {},
): void {
  root.replaceChildren()

  const header = document.createElement('div')
  header.className = 'vdt-row'

  const icon = document.createElement('img')
  icon.className = 'vdt-icon'
  icon.src = model.iconPath
  icon.alt = ''
  icon.width = 16
  icon.height = 16
  header.append(icon)

  const title = document.createElement('div')
  title.className = 'vdt-title'
  title.textContent = model.title
  header.append(title)

  if (model.status === 'not-found') {
    const button = document.createElement('button')
    button.className = 'vdt-btn'
    button.type = 'button'
    button.textContent = 'Check again'
    button.addEventListener('click', () => handlers.onCheckAgain?.())
    header.append(button)
  } else if (model.meta) {
    const meta = document.createElement('div')
    meta.className = model.metaTone === 'warn' ? 'vdt-meta vdt-meta-warn' : 'vdt-meta vdt-mono'
    meta.textContent = model.meta
    header.append(meta)
  }

  root.append(header)

  if (model.status === 'enabled') {
    const row = document.createElement('div')
    row.className = 'vdt-row vdt-row-between'

    const desc = document.createElement('p')
    desc.className = 'vdt-desc'
    desc.append('Open DevTools → ')
    const strong = document.createElement('strong')
    strong.textContent = 'Vue'
    desc.append(strong)
    row.append(desc)

    if (model.shortcut) {
      const kbd = document.createElement('kbd')
      kbd.className = 'vdt-kbd'
      kbd.textContent = model.shortcut
      row.append(kbd)
    }

    root.append(row)
    return
  }

  if (model.status === 'disabled') {
    const desc = document.createElement('p')
    desc.className = 'vdt-desc'
    desc.append('Set ')
    const code = document.createElement('code')
    code.textContent = '__VUE_PROD_DEVTOOLS__'
    desc.append(code, ' to inspect.')
    root.append(desc)

    const footer = document.createElement('div')
    footer.className = 'vdt-row vdt-row-between'

    const fw = document.createElement('span')
    fw.className = 'vdt-meta vdt-mono'
    fw.textContent = model.framework ?? 'Production'
    footer.append(fw)

    const link = document.createElement('a')
    link.className = 'vdt-link'
    link.href = PROD_DEVTOOLS_DOCS_URL
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.textContent = 'Docs ↗'
    footer.append(link)

    root.append(footer)
    return
  }

  const hint = document.createElement('p')
  hint.className = 'vdt-foot'
  hint.append('Allow file URL access for ')
  const mono = document.createElement('span')
  mono.className = 'vdt-mono'
  mono.textContent = 'file://'
  hint.append(mono, ' pages.')
  root.append(hint)
}

async function queryActiveTabId(): Promise<number | undefined> {
  if (typeof chrome === 'undefined' || !chrome.tabs?.query) return undefined
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
  return tabs[0]?.id
}

async function queryTabDetection(tabId: number): Promise<VueDevtoolsDetectionPayload | undefined> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      createVueDevtoolsDetectionQueryMessage(tabId),
      (payload?: VueDevtoolsDetectionPayload) => {
        if (chrome.runtime.lastError) {
          resolve(undefined)
          return
        }
        resolve(payload)
      },
    )
  })
}

async function bootstrapPopup(): Promise<void> {
  const root = document.getElementById('app')
  if (!root) return

  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
    navigator.platform

  const load = async () => {
    const tabId = await queryActiveTabId()
    const payload = tabId != null ? await queryTabDetection(tabId) : undefined
    const model = resolvePopupViewModel(payload, { platform })

    renderPopup(root, model, {
      onCheckAgain: () => {
        if (tabId == null) return
        chrome.tabs.sendMessage(
          tabId,
          createVueDevtoolsDetectionRequestMessage(),
          () => chrome.runtime.lastError,
        )
        window.setTimeout(() => {
          void load()
        }, RECHECK_DELAY_MS)
      },
    })
  }

  await load()
}

if (typeof document !== 'undefined' && document.getElementById('app')) {
  void bootstrapPopup()
}
