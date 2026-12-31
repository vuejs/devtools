import type { BrowserContext, Worker } from 'playwright'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium } from 'playwright'
import { createDevtoolsExtensionPortName } from '../../packages/kit/src/rpc/channels/extension'
import { startBrowserFixtureServers, type BrowserFixtureServers } from '../fixtures'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const extensionPath = resolve(repositoryRoot, 'packages/chrome')

describe('Chrome MV3 extension smoke test', () => {
  let context: BrowserContext | undefined
  let fixture: BrowserFixtureServers | undefined
  let serviceWorker: Worker | undefined
  let userDataDir: string | undefined

  beforeAll(async () => {
    await Promise.all([
      access(resolve(extensionPath, 'manifest.json')),
      access(resolve(extensionPath, 'dist/backend.js')),
      access(resolve(extensionPath, 'dist/background.js')),
    ])

    fixture = await startBrowserFixtureServers()
    userDataDir = await mkdtemp(join(tmpdir(), 'vue-devtools-chrome-'))
    context = await chromium.launchPersistentContext(userDataDir, {
      args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
      channel: 'chromium',
      headless: true,
    })
    serviceWorker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'))
  })

  afterAll(async () => {
    await context?.close()
    await fixture?.close()
    if (userDataDir) await rm(userDataDir, { force: true, recursive: true })
  })

  it('loads the extension and keeps detection working across reloads and navigation', async () => {
    if (!context || !fixture || !serviceWorker) throw new Error('Smoke fixture did not start')

    const page = await context.newPage()
    await page.goto(fixture.mainUrl)
    await waitForVueDetection(page)

    const detection = await page.evaluate(
      () =>
        (
          window as typeof window & {
            __VUE_DEVTOOLS_EXTENSION_STATE__?: { installed?: boolean; vueDetected?: boolean }
          }
        ).__VUE_DEVTOOLS_EXTENSION_STATE__,
    )
    const { badge, popup } = await serviceWorker.evaluate(async (pageUrl) => {
      const chromeApi = (
        globalThis as typeof globalThis & {
          chrome: {
            action: {
              getBadgeText(options: { tabId: number }): Promise<string>
              getPopup(options: { tabId: number }): Promise<string>
            }
            tabs: { query(options: object): Promise<Array<{ id?: number; url?: string }>> }
          }
        }
      ).chrome
      const tabs = await chromeApi.tabs.query({})
      const tab = tabs.find((candidate) => candidate.url === pageUrl)
      if (tab?.id == null) throw new Error(`Unable to find fixture tab: ${pageUrl}`)
      return {
        badge: await chromeApi.action.getBadgeText({ tabId: tab.id }),
        popup: await chromeApi.action.getPopup({ tabId: tab.id }),
      }
    }, page.url())

    expect(detection).toMatchObject({ installed: true, vueDetected: true })
    expect(page.frames()).toHaveLength(2)
    expect(popup).toContain('/app/popups/popup.html')
    expect(badge).toBe('!')

    await page.reload()
    await waitForVueDetection(page)

    const navigationUrl = `${fixture.mainUrl}?navigation=1`
    await page.goto(navigationUrl)
    await waitForVueDetection(page)

    await page.close()
    await expect
      .poll(
        () =>
          serviceWorker?.evaluate(async (pageUrl) => {
            const tabs = await (
              globalThis as typeof globalThis & {
                chrome: {
                  tabs: { query(options: object): Promise<Array<{ url?: string }>> }
                }
              }
            ).chrome.tabs.query({})
            return tabs.some((tab) => tab.url === pageUrl)
          }, navigationUrl),
        { timeout: 5_000 },
      )
      .toBe(false)
  })

  // Chrome reports `loading` for same-document navigations too, which resets the tab state.
  it('keeps the Vue popup across same-document navigations', async () => {
    if (!context || !fixture || !serviceWorker) throw new Error('Smoke fixture did not start')

    const page = await context.newPage()
    await page.goto(fixture.mainUrl)
    await waitForVueDetection(page)
    const getPopup = () =>
      serviceWorker!.evaluate(async (pageUrl) => {
        const chromeApi = (
          globalThis as typeof globalThis & {
            chrome: {
              action: { getPopup(options: { tabId: number }): Promise<string> }
              tabs: { query(options: object): Promise<Array<{ id?: number; url?: string }>> }
            }
          }
        ).chrome
        const tab = (await chromeApi.tabs.query({})).find((candidate) => candidate.url === pageUrl)
        if (tab?.id == null) throw new Error(`Unable to find fixture tab: ${pageUrl}`)
        return await chromeApi.action.getPopup({ tabId: tab.id })
      }, page.url())

    await expect.poll(getPopup, { timeout: 5_000 }).toContain('/app/popups/popup.html')

    await page.evaluate(() => history.pushState({}, '', '/routed'))
    await page.waitForTimeout(1_000)
    await expect.poll(getPopup, { timeout: 5_000 }).toContain('/app/popups/popup.html')

    await page.evaluate(() => {
      location.hash = '#section'
    })
    await page.waitForTimeout(1_000)
    await expect.poll(getPopup, { timeout: 5_000 }).toContain('/app/popups/popup.html')

    await page.close()
  })

  it('preserves typed state edits from the panel to the Vue app', async () => {
    if (!context || !fixture || !serviceWorker) throw new Error('Smoke fixture did not start')

    const page = await context.newPage()
    const panel = await context.newPage()
    try {
      await page.goto(fixture.mainUrl)
      await page.addScriptTag({
        path: fileURLToPath(import.meta.resolve('vue/dist/vue.global.js')),
      })
      const state = await page.evaluateHandle(() => {
        const { Vue } = window as typeof window & { Vue: typeof import('vue') }
        const app = Vue.createApp({
          data: () => ({
            nan: 0,
            positive: 0,
            negative: 0,
            date: new Date(0),
            pattern: /old/,
            big: 0n,
          }),
          render: () => null,
        })
        return app.mount(document.createElement('div')).$data
      })
      await waitForVueDetection(page)

      // A standalone panel tab needs the inspected tab ID normally provided by DevTools.
      const tabId = await getFixtureTabId(serviceWorker, page.url())
      await panel.addInitScript((id) => {
        const { chrome } = window as typeof window & { chrome: object }
        Object.assign(chrome, { devtools: { inspectedWindow: { tabId: id } } })
      }, tabId)
      await panel.goto(
        `chrome-extension://${new URL(serviceWorker.url()).host}/dist/app/panel/devtools-panel.html`,
      )

      const edits = {
        nan: NaN,
        positive: Infinity,
        negative: -Infinity,
        date: new Date('2026-01-01T00:00:00Z'),
        pattern: /changed/gi,
        big: 9007199254740993n,
      }
      for (const [key, value] of Object.entries(edits)) {
        const row = panel.getByText(key, { exact: true }).locator('..')
        await row.hover()
        await row.getByRole('button', { name: 'Edit state value', exact: true }).click()
        const input = row.getByRole('textbox')
        await input.fill(value instanceof Date ? value.toISOString() : String(value))
        await input.press('Enter')
        await expect
          .poll(() => state.jsonValue(), { timeout: 5_000 })
          .toMatchObject({ [key]: value })
      }
    } finally {
      await panel.close()
      await page.close()
    }
  })

  it('collects only in the selected frame, and nowhere once the panel closes', async () => {
    if (!context || !fixture || !serviceWorker) throw new Error('Smoke fixture did not start')

    const page = await context.newPage()
    await page.goto(fixture.mainUrl)
    await waitForVueDetection(page)
    const tabId = await getFixtureTabId(serviceWorker, page.url())

    const collectingFrames = () =>
      Promise.all(
        page.frames().map((frame) =>
          frame.evaluate(() =>
            (
              window as typeof window & {
                __VUE_DEVTOOLS_EXTENSION_BACKEND__?: {
                  kit: { runtime: { isCollectionActive(): boolean } }
                }
              }
            ).__VUE_DEVTOOLS_EXTENSION_BACKEND__?.kit.runtime.isCollectionActive(),
          ),
        ),
      )

    // Reopening must connect again after the first close disconnected every frame.
    for (let round = 0; round < 2; round++) {
      const panel = await context.newPage()
      await panel.goto(
        `chrome-extension://${new URL(serviceWorker.url()).host}/app/popups/popup.html`,
      )
      await panel.evaluate(
        (name) => {
          interface PanelPort {
            onMessage: { addListener(listener: (message: PanelMessage) => void): void }
            postMessage(message: object): void
          }
          interface PanelMessage {
            type?: string
            frames?: Array<{ frameId: number; main: boolean }>
          }
          const target = window as typeof window & {
            chrome: { runtime: { connect(options: { name: string }): PanelPort } }
            selectSubframe?: () => void
          }
          const port = target.chrome.runtime.connect({ name })
          let subframeId: number | undefined
          port.onMessage.addListener((message) => {
            if (message.type === 'frames:changed')
              subframeId = message.frames?.find((frame) => !frame.main)?.frameId
          })
          target.selectSubframe = () =>
            port.postMessage({
              source: 'vue-devtools:frame-control',
              type: 'frames:select',
              frameId: subframeId,
            })
        },
        createDevtoolsExtensionPortName('panel', tabId),
      )
      await expect.poll(collectingFrames, { timeout: 5_000 }).toEqual([true, false])
      await expect
        .poll(
          async () => {
            await panel.evaluate(() =>
              (window as typeof window & { selectSubframe?: () => void }).selectSubframe?.(),
            )
            return collectingFrames()
          },
          { timeout: 5_000 },
        )
        .toEqual([false, true])
      await panel.close()
      await expect.poll(collectingFrames, { timeout: 5_000 }).toEqual([false, false])
    }
    await page.close()
  })

  // Chrome stops an idle service worker and its in-memory detection state with it.
  it('recovers subframe-only detection after the service worker restarts', async () => {
    if (!context || !fixture || !serviceWorker) throw new Error('Smoke fixture did not start')

    const page = await context.newPage()
    await page.goto(fixture.subframeOnlyUrl)
    const tabId = await getFixtureTabId(serviceWorker, page.url())

    // Ask the way the devtools page does, from an extension page.
    const extensionPage = await context.newPage()
    await extensionPage.goto(
      `chrome-extension://${new URL(serviceWorker.url()).host}/app/popups/not-found.html`,
    )
    const queryVueDetected = () =>
      extensionPage.evaluate(
        (id) =>
          new Promise<boolean>((resolve) => {
            const chromeApi = (
              globalThis as typeof globalThis & {
                chrome: {
                  runtime: {
                    lastError?: unknown
                    sendMessage(
                      message: object,
                      callback: (payload?: { vueDetected?: boolean }) => void,
                    ): void
                  }
                }
              }
            ).chrome
            chromeApi.runtime.sendMessage(
              { source: 'vue-devtools:chrome', tabId: id, type: 'vue-devtools:detection-query' },
              (payload) => {
                resolve(!chromeApi.runtime.lastError && !!payload?.vueDetected)
              },
            )
          }),
        tabId,
      )

    await expect.poll(queryVueDetected, { timeout: 10_000 }).toBe(true)

    const cdp = await context.newCDPSession(extensionPage)
    await cdp.send('ServiceWorker.enable')
    await cdp.send('ServiceWorker.stopAllWorkers')

    await expect.poll(queryVueDetected, { interval: 1_000, timeout: 5_000 }).toBe(true)

    await extensionPage.close()
    await page.close()
  })
})

async function getFixtureTabId(worker: Worker, url: string): Promise<number> {
  const tabId = await worker.evaluate(async (pageUrl) => {
    const tabs = await (
      globalThis as typeof globalThis & {
        chrome: {
          tabs: { query(options: object): Promise<Array<{ id?: number; url?: string }>> }
        }
      }
    ).chrome.tabs.query({})
    return tabs.find((tab) => tab.url === pageUrl)?.id
  }, url)
  if (tabId == null) throw new Error('Unable to find fixture tab')
  return tabId
}

async function waitForVueDetection(page: import('playwright').Page): Promise<void> {
  await page.waitForFunction(
    () =>
      Boolean(
        (
          window as typeof window & {
            __VUE_DEVTOOLS_EXTENSION_STATE__?: { vueDetected?: boolean }
          }
        ).__VUE_DEVTOOLS_EXTENSION_STATE__?.vueDetected,
      ),
    undefined,
    { timeout: 10_000 },
  )
}
