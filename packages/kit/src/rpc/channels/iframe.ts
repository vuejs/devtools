import type { DevtoolsRpcClient } from '../client'
import type { DevtoolsClientHost } from '../connect'
import type { DevtoolsRpcServer } from '../server'
import { DEFAULT_DEVTOOLS_RPC_CHANNEL_ID } from '../constants'
import { connectPanelChannel } from 'devframe/in-page-channel'
import type { TimelinePanelProtocol } from '../in-page-protocol'
import { readString } from '../../runtime/handlers/shared'
import type { RuntimeCommand, RuntimeQuery } from '../../runtime'
import { DEVTOOLS_RPC_QUERY, DEVTOOLS_RPC_COMMAND, DEVTOOLS_RPC_EVENTS } from '../constants'
import { parseDevtoolsRpcEventBatch } from '../types'

export interface StartIframeDevtoolsRpcHostOptions {
  window?: Window
  channelId?: string
  allowedOrigins?: string[]
}

export interface ConnectDevtoolsIframeClientOptions {
  window?: Window
  targetWindow?: Window
  targetOrigin?: string
  channelId?: string
}

export function startIframeDevtoolsRpcHost(
  server: DevtoolsRpcServer,
  options: StartIframeDevtoolsRpcHostOptions = {},
): () => void {
  const host = server.attachInPage({
    name: options.channelId ?? DEFAULT_DEVTOOLS_RPC_CHANNEL_ID,
    window: options.window ?? getWindow() ?? false,
    allowedOrigins: options.allowedOrigins,
  })
  return () => host.dispose()
}

export function connectDevtoolsIframeClient(
  options: ConnectDevtoolsIframeClientOptions = {},
): DevtoolsRpcClient {
  const clientWindow = options.window ?? getWindow()
  if (!clientWindow) throw new Error('Devtools iframe RPC requires a browser window')
  const timelinePages = new Set<string>()
  const channel = connectPanelChannel<TimelinePanelProtocol>({
    name: options.channelId ?? DEFAULT_DEVTOOLS_RPC_CHANNEL_ID,
    window: clientWindow,
    targets: options.targetWindow ? [options.targetWindow] : undefined,
    allowedOrigins: options.targetOrigin ? [options.targetOrigin] : undefined,
    functions: {
      ownsTimelinePage: { handler: (clientId) => timelinePages.has(clientId) },
    },
  })
  // Without this the page script only notices a closed or reloaded panel after its
  // heartbeat times out (about 12s), and keeps collecting and emitting until then.
  // Closing sends `bye`, so the page stops right away. A persisted pagehide means the
  // whole tab enters the back/forward cache, page script included, so keep the channel.
  const closeOnPageHide = (event: Event) => {
    if (!(event as PageTransitionEvent).persisted) channel.close()
  }
  clientWindow.addEventListener('pagehide', closeOnPageHide)
  const query = <T>(request: RuntimeQuery): Promise<T> =>
    channel.call(DEVTOOLS_RPC_QUERY, request) as Promise<T>
  const command = (request: RuntimeCommand) => {
    if (request.type === 'timeline:setPageOpen') {
      const clientId = readString(request.payload, 'clientId')
      if (clientId) timelinePages.add(clientId)
    }
    return channel.call(DEVTOOLS_RPC_COMMAND, request)
  }
  return {
    query: query as DevtoolsRpcClient['query'],
    queryCustom: query,
    command,
    commandCustom: command,
    onEvent: (handler) =>
      channel.on(DEVTOOLS_RPC_EVENTS, (batch) => {
        for (const event of parseDevtoolsRpcEventBatch(batch)) handler(event)
      }),
    onConnectionChanged: (handler) => channel.events.on('status:updated', handler),
    dispose: () => {
      clientWindow.removeEventListener('pagehide', closeOnPageHide)
      channel.close()
    },
  }
}

export function createIframeDevtoolsClientHost(
  options: ConnectDevtoolsIframeClientOptions = {},
): DevtoolsClientHost {
  return {
    kind: 'iframe',
    available() {
      return isIframeDevtoolsClientHostAvailable(options)
    },
    connect() {
      return connectDevtoolsIframeClient(options)
    },
  }
}

export function isIframeDevtoolsClientHostAvailable(
  options: Pick<ConnectDevtoolsIframeClientOptions, 'window' | 'targetWindow'> = {},
): boolean {
  const clientWindow = options.window ?? getWindow()
  if (!clientWindow) return false

  const targetWindow = options.targetWindow ?? clientWindow.parent
  return !!targetWindow && targetWindow !== clientWindow
}

function getWindow(): Window | undefined {
  return typeof window === 'undefined' ? undefined : window
}
