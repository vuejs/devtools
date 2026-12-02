import { afterEach, describe, expect, it } from 'vitest'
import type { DevtoolsRpcClient } from '../../../packages/kit/src/rpc/client'
import type { DevtoolsRpcServer } from '../../../packages/kit/src/rpc/server'
import type { DevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import {
  connectDevtoolsIframeClient,
  startIframeDevtoolsRpcHost,
} from '../../../packages/kit/src/rpc/channels/iframe'
import { createDevtoolsRpcServer } from '../../../packages/kit/src/rpc/server'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'

const ORIGIN = 'https://app.test'

let client: DevtoolsRpcClient | undefined
let disposeHost: (() => void) | undefined
let runtime: DevtoolsRuntime | undefined
let server: DevtoolsRpcServer | undefined

afterEach(() => {
  client?.dispose()
  disposeHost?.()
  server?.dispose()
  runtime?.dispose()
  client = undefined
})

type FakeWindow = EventTarget & {
  location: { origin: string }
  parent: FakeWindow
  postMessage(data: unknown, targetOrigin: string, transfer?: Transferable[]): void
}

// A host page and a panel iframe that talk through `postMessage` like real windows.
function createWindows() {
  const host = new EventTarget() as FakeWindow
  const panel = new EventTarget() as FakeWindow
  const connect = (target: FakeWindow, source: FakeWindow) => {
    target.location = { origin: ORIGIN }
    target.postMessage = (data, _targetOrigin, transfer = []) => {
      queueMicrotask(() =>
        target.dispatchEvent(
          Object.assign(new Event('message'), { data, origin: ORIGIN, ports: transfer, source }),
        ),
      )
    }
  }
  connect(host, panel)
  connect(panel, host)
  host.parent = host
  panel.parent = host
  return { host, panel }
}

async function connectPanel() {
  const { host, panel } = createWindows()
  runtime = createDevtoolsRuntime({ collectionInitiallyActive: false })
  server = createDevtoolsRpcServer(runtime)
  disposeHost = startIframeDevtoolsRpcHost(server, { window: host as unknown as Window })
  client = connectDevtoolsIframeClient({ window: panel as unknown as Window })
  await expect(client.query({ type: 'runtime:health' })).resolves.toMatchObject({
    status: 'ready',
  })
  expect(runtime.isCollectionActive()).toBe(true)
  return { runtime, panel }
}

function hidePage(panel: FakeWindow, persisted: boolean) {
  panel.dispatchEvent(Object.assign(new Event('pagehide'), { persisted }))
}

describe('iframe client page hide', () => {
  it('disconnects from the page script as soon as the panel page unloads', async () => {
    const { runtime, panel } = await connectPanel()

    hidePage(panel, false)

    // Well before the page script's 12s heartbeat timeout.
    await expect.poll(() => runtime.isCollectionActive(), { timeout: 1_000 }).toBe(false)
    expect(runtime.performance.snapshot().attachedClients).toBe(0)
  })

  it('stays connected when the page enters the back/forward cache', async () => {
    const { runtime, panel } = await connectPanel()

    hidePage(panel, true)
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(runtime.isCollectionActive()).toBe(true)
    await expect(client!.query({ type: 'runtime:health' })).resolves.toMatchObject({
      status: 'ready',
    })
  })

  it('stops listening for page hide after dispose', async () => {
    const { runtime, panel } = await connectPanel()
    client!.dispose()
    client = undefined
    await expect.poll(() => runtime.isCollectionActive(), { timeout: 1_000 }).toBe(false)

    expect(() => hidePage(panel, false)).not.toThrow()
  })
})
