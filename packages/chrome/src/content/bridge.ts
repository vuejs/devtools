import {
  createDevtoolsExtensionPortName,
  DEVTOOLS_IFRAME_RPC_CONNECT,
  DEVTOOLS_IFRAME_RPC_DISCONNECT,
  DEVTOOLS_IFRAME_RPC_SOURCE,
  isDevtoolsExtensionFrameControlMessage,
} from '@vue/devtools-kit/client'
import { CHROME_DEVTOOLS_RPC_CHANNEL_ID } from '../shared/rpc'

interface PageRuntimeConnection {
  dispose(): void
}

interface IsolatedWorldDevtoolsState {
  __VUE_DEVTOOLS_CHROME_PAGE_RUNTIME_CONNECTION__?: PageRuntimeConnection
}

const isolatedWorldDevtoolsState = globalThis as typeof globalThis & IsolatedWorldDevtoolsState

isolatedWorldDevtoolsState.__VUE_DEVTOOLS_CHROME_PAGE_RUNTIME_CONNECTION__?.dispose()
isolatedWorldDevtoolsState.__VUE_DEVTOOLS_CHROME_PAGE_RUNTIME_CONNECTION__ =
  connectPageRuntimeToBackground()

function connectPageRuntimeToBackground(): PageRuntimeConnection {
  const backgroundPort = chrome.runtime.connect({
    name: createDevtoolsExtensionPortName('page'),
  })
  // The page runtime collects while attached, so only the frame the panel uses has a port.
  let pageRuntimePort: MessagePort | undefined
  let disposed = false

  const forwardPageRuntimeMessageToBackground = (event: MessageEvent) => {
    backgroundPort.postMessage(event.data)
  }
  const attachPageRuntime = () => {
    if (pageRuntimePort) return
    const channel = new MessageChannel()
    pageRuntimePort = channel.port1
    pageRuntimePort.addEventListener('message', forwardPageRuntimeMessageToBackground)
    pageRuntimePort.start()
    window.postMessage(
      {
        channelId: CHROME_DEVTOOLS_RPC_CHANNEL_ID,
        source: DEVTOOLS_IFRAME_RPC_SOURCE,
        type: DEVTOOLS_IFRAME_RPC_CONNECT,
      },
      '*',
      [channel.port2],
    )
  }
  const detachPageRuntime = () => {
    if (!pageRuntimePort) return
    pageRuntimePort.removeEventListener('message', forwardPageRuntimeMessageToBackground)
    pageRuntimePort.postMessage({
      source: DEVTOOLS_IFRAME_RPC_SOURCE,
      type: DEVTOOLS_IFRAME_RPC_DISCONNECT,
    })
    pageRuntimePort.close()
    pageRuntimePort = undefined
  }
  const onBackgroundMessage = (message: unknown) => {
    if (disposed) return
    if (!isDevtoolsExtensionFrameControlMessage(message)) pageRuntimePort?.postMessage(message)
    else if (message.type === 'frames:attachRuntime') attachPageRuntime()
    else if (message.type === 'frames:detachRuntime') detachPageRuntime()
  }
  const onPageHide = () => {
    dispose()
  }
  const dispose = (disconnectBackground = true) => {
    if (disposed) return
    disposed = true
    backgroundPort.onMessage.removeListener(onBackgroundMessage)
    backgroundPort.onDisconnect.removeListener(onBackgroundPortDisconnect)
    window.removeEventListener('pagehide', onPageHide)
    detachPageRuntime()
    if (disconnectBackground) backgroundPort.disconnect()

    if (
      isolatedWorldDevtoolsState.__VUE_DEVTOOLS_CHROME_PAGE_RUNTIME_CONNECTION__?.dispose ===
      dispose
    ) {
      delete isolatedWorldDevtoolsState.__VUE_DEVTOOLS_CHROME_PAGE_RUNTIME_CONNECTION__
    }
  }
  const onBackgroundPortDisconnect = () => {
    dispose(false)
  }

  backgroundPort.onMessage.addListener(onBackgroundMessage)
  backgroundPort.onDisconnect.addListener(onBackgroundPortDisconnect)
  window.addEventListener('pagehide', onPageHide)

  return { dispose }
}
