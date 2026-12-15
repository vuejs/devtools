import type { DevtoolsRuntime } from '../runtime'
import type { DevtoolsGlobalHook, DevtoolsHookableBridge, DevtoolsHookTarget } from './types'
import { normalizeHookEvent } from './normalize'

export interface InstallDevtoolsHookOptions {
  runtime: DevtoolsRuntime
  target?: DevtoolsHookTarget
  replay?: boolean
}

export interface InstalledDevtoolsHook {
  hook: DevtoolsGlobalHook
  dispose(): void
}

const DEFAULT_TARGET = globalThis as DevtoolsHookTarget

// Hook events whose runtime counterparts are processed while collection is inactive.
const COLLECTED_WHILE_INACTIVE = new Set(['app:init', 'app:unmount', 'devtools-plugin:setup'])

export function createDevtoolsGlobalHook(): DevtoolsGlobalHook {
  return {
    id: 'vue-devtools-next',
    devtoolsVersion: '7.0',
    enabled: true,
    apps: [],
    events: new Map(),
    cleanupBuffer() {
      // This hook dispatches immediately and has no component event buffer.
      // Returning false tells Vue to emit the component:removed notification.
      return false
    },
    on(event, handler) {
      const handlers = this.events.get(event) ?? new Set<Function>()
      handlers.add(handler)
      this.events.set(event, handlers)
      return () => this.off(event, handler)
    },
    once(event, handler) {
      const onceHandler = (...args: unknown[]) => {
        this.off(event, onceHandler)
        handler(...args)
      }
      this.on(event, onceHandler)
    },
    off(event, handler) {
      this.events.get(event)?.delete(handler)
    },
    emit(event, ...payload) {
      const handlers = this.events.get(event)
      if (handlers) {
        for (const handler of handlers) handler(...payload)
      }
    },
  }
}

export function installDevtoolsHook(options: InstallDevtoolsHookOptions): InstalledDevtoolsHook {
  const target = options.target ?? DEFAULT_TARGET
  const hook = target.__VUE_DEVTOOLS_GLOBAL_HOOK__ ?? createDevtoolsGlobalHook()
  const hookableBridge =
    target.__VUE_DEVTOOLS_HOOK ?? target.__VUE_DEVTOOLS_HOOK__ ?? createDevtoolsHookableBridge()
  const disposers: Array<() => void> = []

  const eventNames = [
    'app:init',
    'app:unmount',
    'component:added',
    'component:updated',
    'component:removed',
    'component:emit',
    'perf:start',
    'perf:end',
    'devtools-plugin:setup',
  ]

  for (const eventName of eventNames) {
    const collectedWhileInactive = COLLECTED_WHILE_INACTIVE.has(eventName)
    const componentChange =
      eventName === 'component:added' ||
      eventName === 'component:updated' ||
      eventName === 'component:removed'
    disposers.push(
      hook.on(eventName, (...payload: unknown[]) => {
        trackVaporChild(options.runtime, eventName, payload)
        // The runtime drops these while no client is attached. Skip building the event
        // so every render of an app with DevTools closed stays close to a bare hook.
        if (
          !collectedWhileInactive &&
          !options.runtime.isCollectionActive() &&
          !(componentChange && options.runtime.isCollectionPaused())
        ) {
          options.runtime.performance.recordReceived()
          options.runtime.performance.recordDropped()
          return
        }
        if (
          (eventName === 'perf:start' || eventName === 'perf:end') &&
          !options.runtime.isPerfEventUsed(eventName, payload[2], payload[3] as string)
        )
          return
        const event = normalizeHookEvent(options.runtime.registry, eventName, payload)
        if (event) options.runtime.dispatch(event)
      }),
    )
  }

  disposers.push(
    hookableBridge.hook('devtools-plugin:setup', (descriptor: unknown, setup: unknown) => {
      const event = normalizeHookEvent(options.runtime.registry, 'devtools-plugin:setup', [
        descriptor,
        setup,
      ])
      if (event) options.runtime.dispatch(event)
    }),
  )

  if (!target.__VUE_DEVTOOLS_GLOBAL_HOOK__) target.__VUE_DEVTOOLS_GLOBAL_HOOK__ = hook
  if (!target.__VUE_DEVTOOLS_HOOK) target.__VUE_DEVTOOLS_HOOK = hookableBridge
  if (!target.__VUE_DEVTOOLS_HOOK__) target.__VUE_DEVTOOLS_HOOK__ = hookableBridge

  if (options.replay ?? true) {
    target.__VUE_DEVTOOLS_HOOK_REPLAY__?.forEach((replay) => replay(hook))
    target.__VUE_DEVTOOLS_HOOK_REPLAY__ = []
  }

  return {
    hook,
    dispose() {
      disposers.forEach((dispose) => dispose())
    },
  }
}

// A Vapor child inserted into an element (`<div><Child /></div>`) is not reachable from
// its parent's block, and on first mount its `component:added` fires before `app:init`,
// when the app is not registered yet. Record the parent link from every hook event,
// whether or not the app is known, so the tree can find the child later.
function trackVaporChild(runtime: DevtoolsRuntime, eventName: string, payload: unknown[]) {
  const instance = payload[3]
  if (!instance || typeof instance !== 'object') return
  if (eventName === 'component:added') runtime.registry.trackVaporChild(instance)
  else if (eventName === 'component:removed') runtime.registry.untrackVaporChild(instance)
}

function createDevtoolsHookableBridge(): DevtoolsHookableBridge {
  const handlers = new Map<string, Set<Function>>()

  return {
    hook(event, handler) {
      const eventHandlers = handlers.get(event) ?? new Set<Function>()
      eventHandlers.add(handler)
      handlers.set(event, eventHandlers)

      return () => {
        eventHandlers.delete(handler)
      }
    },
    async callHook(event, ...payload) {
      await Promise.all([...(handlers.get(event) ?? [])].map((handler) => handler(...payload)))
    },
  }
}
