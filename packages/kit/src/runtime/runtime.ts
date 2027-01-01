import { ValueHandleRegistry } from '../codec'
import type { AppsSnapshotMessage } from '../protocol'
import type { RuntimeRequests } from '../protocol/requests'
import { resolveRuntimeBudget, type RuntimeBudget, type RuntimeBudgetInput } from './budget'
import {
  cancelComponentInspection,
  type ComponentInspectorDockController,
  setComponentInspectorDockController,
} from './component-inspector'
import { ComponentTreeStore, type ComponentTreePatchBatch } from './components'
import { createRuntimeEventLog, type RuntimeEventLog } from './events'
import { registerComponentHandlers, visitNode } from './handlers/components'
import { registerInspectorHandlers } from './handlers/inspectors'
import { registerRouterHandlers } from './handlers/router'
import { readBoolean } from './handlers/shared'
import { registerTimelineHandlers } from './handlers/timeline'
import { RuntimeInspectorStore } from './inspectors'
import { createRuntimePerformanceMonitor, type RuntimePerformanceMonitor } from './performance'
import { type ComponentRecord, type ComponentSnapshot, RuntimeRegistry } from './registry'
import { createRuntimeScheduler, type RuntimeScheduler } from './scheduler'
import { ComponentStateCollector } from './state'
import { createRuntimeTimeline, type RuntimeTimelineController } from './timeline'
import type {
  AppId,
  MaybePromise,
  RuntimeCommand,
  RuntimeCommandResult,
  RuntimeDomainEvent,
  RuntimeDomainEventType,
  RuntimeEvent,
  RuntimeEventHandler,
  RuntimeQuery,
} from './types'
import { createComponentUpdateHighlight } from './update-highlight'
import { isVaporUpdateMeasure } from './vapor'

export type RuntimeQueryHandler<T = unknown> = (
  query: RuntimeQuery,
  runtime: DevtoolsRuntime,
) => MaybePromise<T>

export type RuntimeCommandHandler<Payload = unknown> = (
  command: RuntimeCommand<Payload>,
  runtime: DevtoolsRuntime,
) => MaybePromise<RuntimeCommandResult | void>

export interface DevtoolsRuntime extends RuntimeRequests {
  readonly budget: RuntimeBudget
  readonly components: ComponentTreeStore
  readonly componentState: ComponentStateCollector
  readonly events: RuntimeEventLog
  readonly inspectors: RuntimeInspectorStore
  readonly performance: RuntimePerformanceMonitor
  readonly registry: RuntimeRegistry
  readonly scheduler: RuntimeScheduler
  isCollectionActive(): boolean
  isCollectionPaused(): boolean
  /** Whether the Timeline, update highlighting or Vapor update detection uses this measure. */
  isPerfEventUsed(type: 'perf:start' | 'perf:end', instance: unknown, phase: string): boolean
  setCollectionActive(active: boolean, attachedClients?: number): void
  removeTimelinePage(clientId: string): void
  dispatch(event: RuntimeEvent): void
  registerQuery<T>(type: string, handler: RuntimeQueryHandler<T>): () => void
  registerCommand<Payload = unknown>(
    type: string,
    handler: RuntimeCommandHandler<Payload>,
  ): () => void
  setPluginHookRunner(
    runner: ((key: string, payload: unknown, pluginId?: string) => Promise<void>) | undefined,
    hasHook?: (key: string, app?: object) => boolean,
  ): void
  hasPluginHook(key: string, app?: object): boolean
  callPluginHook(key: string, payload: unknown, pluginId?: string): Promise<void>
  subscribe(type: '*', handler: RuntimeEventHandler): () => void
  subscribe<Type extends RuntimeDomainEventType>(
    type: Type,
    handler: RuntimeEventHandler<Extract<RuntimeDomainEvent, { type: Type }>>,
  ): () => void
  dispose(): void
}

export interface CreateDevtoolsRuntimeOptions {
  budget?: RuntimeBudgetInput
  collectionInitiallyActive?: boolean
  componentInspectorDockController?: ComponentInspectorDockController
}

export function createDevtoolsRuntime(options: CreateDevtoolsRuntimeOptions = {}): DevtoolsRuntime {
  const queryHandlers = new Map<string, RuntimeQueryHandler>()
  const commandHandlers = new Map<string, RuntimeCommandHandler>()
  const events = createRuntimeEventLog()
  const registry = new RuntimeRegistry()
  const budget = resolveRuntimeBudget(options.budget)
  const components = new ComponentTreeStore(registry, budget.components)
  const componentState = new ComponentStateCollector(registry, budget)
  const inspectors = new RuntimeInspectorStore()
  const performance = createRuntimePerformanceMonitor(options.collectionInitiallyActive ?? true)
  const timelineValueHandles = new ValueHandleRegistry({ maxHandles: budget.state.maxHandles })
  const scheduler = createRuntimeScheduler()
  let timeline: RuntimeTimelineController | undefined
  let highlight: ReturnType<typeof createComponentUpdateHighlight> | undefined
  let hasPluginHook: ((key: string, app?: object) => boolean) | undefined
  let pluginHookRunner:
    | ((key: string, payload: unknown, pluginId?: string) => Promise<void>)
    | undefined
  let collectionActive = options.collectionInitiallyActive ?? true
  let addSeed = 0
  let attachedClients = 0
  const staleTreeAppIds = new Set<AppId>()

  const visitUpdatedNode = (node: ComponentSnapshot, instance: object) =>
    visitNode(runtime, node, instance, '')
  const publishVisitorUpdates = (batch: ComponentTreePatchBatch) =>
    events.dispatch({ type: 'components:treePatched', time: Date.now(), ...batch })

  // `dispatchRaw` is false when the raw hook event was already dispatched, as for
  // deferred adds, so subscribers see each add once and before its remove.
  function processEvent(event: RuntimeEvent, dispatchRaw = true): void {
    let tracked: ComponentRecord | undefined
    if (event.type === 'component:update' && collectionActive && pluginHookRunner) {
      const id = registry.getComponentId(event.instance)
      if (id && components.isVisible(event.appId, id)) {
        const app = registry.getApp(event.appId)
        if (app && runtime.hasPluginHook('visitComponentTree', app.app))
          tracked = app.components.get(id)
      }
    }
    const edits = tracked && components.previousVisitorEdits(tracked)
    const result = registry.apply(event)
    const record = result && 'appId' in result ? result : undefined
    const componentId = record?.id
    const patchBatch =
      // Keep the app and root registered, but don't walk children for a tree
      // nobody can see. The first snapshot reads the live tree on connection.
      event.type === 'app:init' &&
      (collectionActive || attachedClients > 0) &&
      result &&
      'components' in result
        ? components.syncApp(result)
        : event.type === 'component:add' ||
            event.type === 'component:update' ||
            event.type === 'component:remove'
          ? components.apply(event, record, edits)
          : undefined

    if (dispatchRaw) events.dispatch(event)

    switch (event.type) {
      case 'app:init':
        events.dispatch({
          type: 'apps:changed',
          time: event.time,
          appId: result && 'components' in result ? result.id : undefined,
        })
        break
      case 'app:unmount': {
        cancelComponentInspection()
        const appId = result && 'components' in result ? result.id : undefined
        if (result && 'components' in result) {
          staleTreeAppIds.delete(result.id)
          components.removeApp(result.id)
          componentState.forgetAppVersions(result.components)
        }
        for (const removed of inspectors.removeByApp(event.app)) {
          events.dispatch({
            type: 'inspectors:changed',
            time: event.time,
            appId,
            inspectorId: removed.options.id,
            pluginId: removed.pluginId,
            reason: 'remove',
          })
        }
        events.dispatch({ type: 'apps:changed', time: event.time })
        break
      }
      case 'component:add':
      case 'component:update':
      case 'component:remove':
        if (patchBatch)
          events.dispatch({ type: 'components:treePatched', time: event.time, ...patchBatch })
        // Only a component whose state a client read can have a stale snapshot. That
        // always holds for updates, which are dispatched only for those or visible nodes.
        if (
          componentId &&
          (event.type === 'component:update' || componentState.hasSnapshot(componentId))
        ) {
          events.dispatch({
            type: 'components:stateInvalidated',
            time: event.time,
            appId: event.appId,
            componentId,
            version: componentState.invalidate(componentId),
            reason: event.type.split(':')[1] as 'add' | 'update' | 'remove',
          })
        }
        // Publish the final invalidation with the previous sequence intact.
        if (componentId && event.type === 'component:remove')
          componentState.forgetVersion(componentId)
        if (componentId)
          events.dispatch({
            type: 'components:changed',
            time: event.time,
            appId: event.appId,
            componentId,
            reason: event.type.split(':')[1] as 'add' | 'update' | 'remove',
          })
        if (tracked && record === tracked && !record.hidden)
          components.scheduleUpdateVisit(record, visitUpdatedNode, publishVisitorUpdates)
        break
    }
  }

  // Only expanded parents show new children. Elsewhere, skip reading the component and
  // keep a collapsed parent's child count current. Returns false for an expanded parent.
  function addComponentOutsideTree(
    event: Extract<RuntimeEvent, { type: 'component:add' }>,
    dispatchRaw = true,
  ) {
    const parentId = event.parent ? registry.getComponentId(event.parent) : undefined
    if (parentId && components.isTrackingChildrenOf(event.appId, parentId)) return false
    if (dispatchRaw) events.dispatch(event)
    const batch = parentId
      ? components.addPendingChild(event.appId, parentId, event.instance)
      : undefined
    if (batch)
      events.dispatch({
        type: 'components:treePatched',
        time: event.time,
        appId: batch.appId,
        version: batch.version,
        patches: batch.patches,
      })
    return true
  }

  async function query<T>(request: RuntimeQuery): Promise<T> {
    const handler = queryHandlers.get(request.type)
    if (!handler) throw new Error(`Unknown runtime query: ${request.type}`)
    return (await handler(request, runtime)) as T
  }

  async function command(request: RuntimeCommand): Promise<RuntimeCommandResult> {
    const handler = commandHandlers.get(request.type)
    if (!handler) return { status: 0, error: new Error(`Unknown runtime command: ${request.type}`) }
    return (await handler(request, runtime)) ?? { status: 1 }
  }

  const runtime: DevtoolsRuntime = {
    budget,
    components,
    componentState,
    events,
    inspectors,
    performance,
    registry,
    scheduler,
    dispatch(event) {
      performance.recordReceived()
      if (!collectionActive && !isLowOverheadEvent(event)) {
        // Track apps with skipped changes for one tree refresh on resume.
        // Process removals now so the registry and state versions stay current.
        if (
          attachedClients &&
          (event.type === 'component:add' || event.type === 'component:update')
        )
          staleTreeAppIds.add(event.appId)
        if (!attachedClients || event.type !== 'component:remove') {
          performance.recordDropped()
          return
        }
      }

      if (event.type === 'component:update') {
        // Collapsed nodes and debounced updates may never emit a tree patch.
        components.invalidateVisitorSnapshot(event.appId, event.instance)
        const componentId = registry.getComponentId(event.instance)
        // Collapsed subtrees are read from live Vue instances when expanded.
        // Do not materialize their metadata or queue work for every render.
        if (
          !componentId ||
          (!components.isVisible(event.appId, componentId) &&
            !componentState.hasSnapshot(componentId))
        ) {
          events.dispatch(event)
          return
        }
        const key = `component:update:${event.appId}:${componentId}`
        const coalesced = scheduler.schedule(
          key,
          () => processEvent(event),
          // Keep parent updates behind child adds even with zero debounce.
          Math.max(ADD_DELAY_MS, budget.components.updateDebounceMs),
        )
        if (coalesced) performance.recordCoalesced()
        return
      }

      if (event.type === 'component:add' && event.parent) {
        if (!addComponentOutsideTree(event)) {
          events.dispatch(event)
          // Reading the component and building its patch is deferred out of Vue's
          // render. The scheduler runs these in short slices; a list of thousands of
          // rows under an expanded node no longer blocks the frame that mounts it.
          scheduler.schedule(
            `component:add:${addSeed++}`,
            () => {
              if (!addComponentOutsideTree(event, false)) processEvent(event, false)
            },
            ADD_DELAY_MS,
          )
        }
        return
      }

      // A component that was never recorded or counted has nothing to remove.
      if (
        event.type === 'component:remove' &&
        !event.instanceId &&
        event.instance &&
        !registry.getComponentId(event.instance) &&
        !components.isPendingChild(event.instance, event.appId, event.parent)
      ) {
        events.dispatch(event)
        return
      }

      processEvent(event)

      if (event.type === 'perf:end' && isVaporUpdateMeasure(event.instance, event.phase)) {
        runtime.dispatch({
          type: 'component:update',
          appId: event.appId,
          app: event.app,
          instance: event.instance,
          parent: (event.instance as { parent?: object | null }).parent ?? undefined,
          time: event.time,
        })
      }
    },
    isCollectionActive() {
      return collectionActive
    },
    isCollectionPaused() {
      return !collectionActive && attachedClients > 0
    },
    isPerfEventUsed(type, instance, phase) {
      return (
        !!timeline?.isPerformanceRecorded() ||
        !!highlight?.isEnabled() ||
        (type === 'perf:end' && isVaporUpdateMeasure(instance, phase))
      )
    },
    removeTimelinePage(clientId) {
      timeline?.removePage(clientId)
    },
    setCollectionActive(active, clientCount = attachedClients) {
      if (collectionActive !== active) components.invalidateVisitorSnapshot()
      collectionActive = active
      attachedClients = clientCount
      if (!active && clientCount === 0) {
        staleTreeAppIds.clear()
        cancelComponentInspection()
        highlight?.clear()
        timeline?.resetPages()
        components.resetTrackingCache()
        registry.resetComponentTracking()
        componentState.clear()
        scheduler.clear()
        timelineValueHandles.clear()
      }
      performance.setCollectionState(active, attachedClients)
      if (active && staleTreeAppIds.size) {
        for (const appId of staleTreeAppIds) {
          if (registry.getApp(appId))
            events.dispatch({ type: 'components:treeInvalidated', appId, time: Date.now() })
        }
        staleTreeAppIds.clear()
      }
    },
    query: query as RuntimeRequests['query'],
    command,
    queryCustom: query,
    commandCustom: command,
    registerQuery(type, handler) {
      queryHandlers.set(type, handler as RuntimeQueryHandler)
      return () => {
        queryHandlers.delete(type)
      }
    },
    registerCommand(type, handler) {
      commandHandlers.set(type, handler as RuntimeCommandHandler)
      return () => {
        commandHandlers.delete(type)
      }
    },
    setPluginHookRunner(runner, hasHook) {
      pluginHookRunner = runner
      hasPluginHook = hasHook
    },
    hasPluginHook(key, app) {
      return !!pluginHookRunner && (hasPluginHook?.(key, app) ?? true)
    },
    async callPluginHook(key, payload, pluginId) {
      await pluginHookRunner?.(key, payload, pluginId)
    },
    subscribe(type: RuntimeDomainEventType | '*', handler: RuntimeEventHandler) {
      return events.subscribe(type as never, handler as never)
    },
    dispose() {
      components.resetTrackingCache()
      highlight?.dispose()
      cancelComponentInspection()
      setComponentInspectorDockController(undefined)
      pluginHookRunner = undefined
      hasPluginHook = undefined
      timeline?.dispose()
      timeline = undefined
      queryHandlers.clear()
      commandHandlers.clear()
      scheduler.clear()
      componentState.clear()
      timelineValueHandles.clear()
      inspectors.clear()
      events.clear()
    },
  }

  setComponentInspectorDockController(options.componentInspectorDockController)
  timeline = createRuntimeTimeline(runtime, timelineValueHandles)
  highlight = createComponentUpdateHighlight(
    runtime as Parameters<typeof createComponentUpdateHighlight>[0],
  )
  runtime.registerQuery<AppsSnapshotMessage>('apps:snapshot', (query) => {
    const includeCount = readBoolean(query.payload, 'includeComponentCount') !== false
    return {
      apps: runtime.registry
        .listApps()
        .map((record) => runtime.registry.toAppSnapshot(record, includeCount)),
    }
  })
  runtime.registerQuery('runtime:health', () => ({
    status: 'ready',
    performance: runtime.performance.snapshot(),
  }))
  registerComponentHandlers(runtime, timelineValueHandles, highlight!, (record) => {
    if (collectionActive)
      components.scheduleUpdateVisit(record, visitUpdatedNode, publishVisitorUpdates)
  })
  registerInspectorHandlers(runtime)
  registerRouterHandlers(runtime)
  registerTimelineHandlers(runtime, timelineValueHandles, timeline)
  return runtime
}

// A timer, unlike a microtask, runs after the task that rendered the components.
const ADD_DELAY_MS = 1

function isLowOverheadEvent(event: RuntimeEvent): boolean {
  return event.type === 'app:init' || event.type === 'app:unmount' || event.type === 'plugin:setup'
}
