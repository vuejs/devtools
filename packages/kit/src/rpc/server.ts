import {
  createPageScriptChannel,
  type CreatePageScriptChannelOptions,
  type PageScriptChannel,
} from 'devframe/in-page-channel'
import type { DevtoolsInPageProtocol } from './types'
import type { TimelinePanelProtocol } from './in-page-protocol'
import { createRpcServer } from 'devframe/rpc/server'
import type { DevtoolsRuntime } from '../runtime'
import { readString } from '../runtime/handlers/shared'
import { markDevToolsClientConnected } from '../plugin/lifecycle'
import { DEVTOOLS_RPC_COMMAND, DEVTOOLS_RPC_EVENTS, DEVTOOLS_RPC_QUERY } from './constants'
import type { DevtoolsRpcChannel, DevtoolsRpcChannelHandle } from './channel'
import type { DevtoolsRpcClientFunctions, DevtoolsRpcServerFunctions } from './types'
import { createComponentEventFilter } from './component-events'
import {
  createRuntimeEventBuffer,
  isRuntimeMessageWithinBudget,
  measureRuntimeMessageBytes,
} from './event-buffer'

export interface DevtoolsRpcServer {
  attachInPage(
    options: Pick<
      CreatePageScriptChannelOptions<DevtoolsInPageProtocol>,
      'name' | 'window' | 'allowedOrigins'
    >,
  ): { channel: PageScriptChannel<DevtoolsInPageProtocol>; dispose(): void }
  attach(channel: DevtoolsRpcChannel): DevtoolsRpcChannelHandle
  dispose(): void
}

export function createDevtoolsRpcServer(runtime: DevtoolsRuntime): DevtoolsRpcServer {
  const componentEvents = createComponentEventFilter(runtime)
  const timelineOwners = new Map<string, object>()
  function removeTimelinePages(owner: object) {
    for (const [id, connection] of timelineOwners) {
      if (connection !== owner) continue
      timelineOwners.delete(id)
      runtime.removeTimelinePage(id)
    }
  }

  const functions: DevtoolsRpcServerFunctions = {
    async [DEVTOOLS_RPC_QUERY](query) {
      componentEvents.observe(query)
      const result = await runtime.queryCustom(query)
      const maxBytes = runtime.budget.transport.maxMessageBytes
      if (!isRuntimeMessageWithinBudget(result, maxBytes)) {
        const bytes = measureRuntimeMessageBytes(result)
        if (bytes > maxBytes) {
          runtime.performance.recordDropped()
          throw new Error(`Runtime query response exceeds maxMessageBytes (${bytes} > ${maxBytes})`)
        }
      }
      return result
    },
    async [DEVTOOLS_RPC_COMMAND](this: object, command) {
      if (command.type === 'components:editState' || command.type === 'inspectors:editState') {
        const payload = command.payload as
          | { value?: unknown; valueIsNegativeZero?: boolean }
          | undefined
        if (payload?.value === 0 && payload.valueIsNegativeZero === true) {
          return runtime.commandCustom({ ...command, payload: { ...payload, value: -0 } })
        }
      }
      if (command.type !== 'timeline:setPageOpen') return runtime.commandCustom(command)
      const clientId = readString(command.payload, 'clientId')
      if (!clientId) return runtime.commandCustom(command)
      timelineOwners.set(clientId, this)
      try {
        return await runtime.commandCustom(command)
      } finally {
        // Plugin activation can delay the command until after disconnection.
        if (!timelineOwners.has(clientId)) runtime.removeTimelinePage(clientId)
      }
    },
  }
  const rpc = createRpcServer<DevtoolsRpcClientFunctions, DevtoolsRpcServerFunctions>(functions)
  const pageChannels = new Set<PageScriptChannel<DevtoolsInPageProtocol>>()
  const connections = new Map<object, () => void>()
  let backpressurePaused = false
  const updateCollectionState = () => {
    if (!connections.size) componentEvents.clear()
    runtime.setCollectionActive(connections.size > 0 && !backpressurePaused, connections.size)
  }
  const eventBuffer = createRuntimeEventBuffer({
    budget: runtime.budget,
    performance: runtime.performance,
    async emit(batch) {
      for (const channel of pageChannels) channel.emit(DEVTOOLS_RPC_EVENTS, batch)
      await rpc.broadcast.$callRaw({
        method: DEVTOOLS_RPC_EVENTS,
        args: [batch],
        event: true,
        optional: true,
      })
    },
    setBackpressurePaused(paused) {
      backpressurePaused = paused
      updateCollectionState()
    },
  })
  const eventDisposer = runtime.subscribe('*', (event) => {
    if (connections.size && componentEvents.accepts(event)) eventBuffer.enqueue(event)
  })

  return {
    attachInPage(options) {
      const handleCommand: DevtoolsRpcServerFunctions[typeof DEVTOOLS_RPC_COMMAND] = async (
        command,
      ) => {
        if (command.type !== 'timeline:setPageOpen') return runtime.commandCustom(command)
        const id = readString(command.payload, 'clientId')
        if (!id) return runtime.commandCustom(command)
        // In-page handlers are shared. Resolve the sending panel once per client id.
        const panels = channel.panels
        let owner = timelineOwners.get(id)
        if (!owner && panels.length === 1) owner = panels[0]
        if (!owner) {
          const answers = panels.map((panel) => panel.call('ownsTimelinePage', id))
          // A slow peer must not delay the panel that claimed the page.
          owner = await Promise.any(
            answers.map(async (answer, index) => {
              if (await answer) return panels[index]
              throw new Error('Timeline belongs to another panel')
            }),
          ).catch(() => undefined)
          if (!owner) {
            // Only a still-connected panel without a working handler needs the legacy fallback.
            const results = await Promise.allSettled(answers)
            if (
              results.some(
                (result, index) => result.status === 'rejected' && connections.has(panels[index]!),
              )
            )
              return runtime.commandCustom(command)
          }
        }
        if (!owner || !connections.has(owner)) return { status: 1 }
        return functions[DEVTOOLS_RPC_COMMAND].call(owner, command)
      }
      const channel = createPageScriptChannel<TimelinePanelProtocol>({
        ...options,
        functions: {
          [DEVTOOLS_RPC_QUERY]: { handler: functions[DEVTOOLS_RPC_QUERY], jsonSerializable: false },
          [DEVTOOLS_RPC_COMMAND]: {
            handler: handleCommand,
            jsonSerializable: false,
          },
        },
      })
      pageChannels.add(channel)
      channel.events.on('panel:connected', (panel) => {
        connections.set(panel, markDevToolsClientConnected())
        updateCollectionState()
      })
      channel.events.on('panel:disconnected', (panel) => {
        removeTimelinePages(panel)
        connections.get(panel)?.()
        connections.delete(panel)
        if (connections.size === 0) eventBuffer.clear()
        updateCollectionState()
      })
      return {
        channel,
        dispose() {
          channel.close()
          pageChannels.delete(channel)
        },
      }
    },
    attach(channel) {
      if (connections.has(channel)) return { dispose() {} }

      connections.set(channel, markDevToolsClientConnected())
      updateCollectionState()
      const clients = rpc.updateChannels((channels) => {
        channels.push(channel)
      })
      const client = clients.at(-1)

      return {
        dispose() {
          if (!connections.has(channel)) return
          if (client) removeTimelinePages(client)
          client?.$close()
          connections.get(channel)?.()
          connections.delete(channel)
          rpc.updateChannels((channels) => {
            const index = channels.indexOf(channel)
            if (index >= 0) channels.splice(index, 1)
          })
          if (connections.size === 0) eventBuffer.clear()
          updateCollectionState()
        },
      }
    },
    dispose() {
      for (const channel of pageChannels) channel.close()
      pageChannels.clear()
      eventDisposer()
      eventBuffer.clear()
      rpc.clients.forEach((client) => client.$close())
      connections.forEach((dispose) => dispose())
      connections.clear()
      timelineOwners.clear()
      rpc.updateChannels((channels) => {
        channels.splice(0, channels.length)
      })
      updateCollectionState()
    },
  }
}
