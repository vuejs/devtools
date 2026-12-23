import type {
  AppSnapshot,
  DevtoolsCapabilitiesMessage,
  ComponentTreeNodeSnapshot as ComponentSnapshot,
  ComponentInspectionResultMessage as ComponentInspectionResult,
  InspectorsListMessage as InspectorsSnapshotResult,
  CustomInspectorTreeNode,
  PluginSnapshot,
  ComponentTreePatch,
  ComponentTreeSnapshotMessage,
  RouterRouteRecordSnapshot,
  RouterSnapshotMessage,
} from '@vue/devtools-kit'
import { supportsReactivityGraphVueVersion } from '@vue/devtools-kit'
import type { DevToolsRpcClient } from '@vitejs/devtools-kit/client'
import type { DevtoolsRpcClient, DevtoolsRpcEvent } from '@vue/devtools-kit/client'
import { computed, ref, shallowRef, watch, type Ref } from 'vue'
import { parseComponentFilter } from './component-tree'
import { findPreferredComponent, persistComponentSelection } from './component-tree-preferences'
import { applyComponentTreePatches as patchComponentTree } from '../utils/component-tree-patches'
import { createDevtoolsConnection } from './devtools-connection'
import { createDevtoolsTimeline } from './devtools-timeline'
import { createDevtoolsState } from './devtools-state'
import { useDevtoolsSettings } from './settings'
import { createComponentTreeLoader } from './component-tree-loader'

export type { TimelineEntry, TimelineLayerEntry } from './devtools-timeline'

export type {
  AppSnapshot,
  ComponentTreeNodeTag,
  CustomInspectorTreeNode,
  PluginSnapshot,
  PluginSettingOption,
  PluginSettingsItem as PluginSettingSchema,
  ComponentTreeNodeSnapshot as ComponentSnapshot,
} from '@vue/devtools-kit'

export type CustomInspectorSnapshot = InspectorsSnapshotResult['inspectors'][number]

const emptyRouterSnapshot: RouterSnapshotMessage = { routes: [] }

const apps = shallowRef<AppSnapshot[]>([])
const components = shallowRef<ComponentSnapshot[]>([])
const componentTreeTruncated = ref(false)
const componentTreeSnapshotCount = ref(0)
const inspectors = shallowRef<CustomInspectorSnapshot[]>([])
const plugins = shallowRef<PluginSnapshot[]>([])
const routerSnapshot = shallowRef<RouterSnapshotMessage>(emptyRouterSnapshot)
const componentRoutePath = computed(
  () =>
    routerSnapshot.value.currentRoute?.path ?? routerSnapshot.value.currentRoute?.fullPath ?? '/',
)
const selectedAppId = ref<string>()
const selectedComponentId = ref<string>()
// A user can explicitly choose the root, even when it is already the default.
let explicitSelectionToken: object | undefined
const loading = ref(false)
const runtimeVersion = ref(0)
let refreshVersion = 0
const MAX_TREE_PATCH_BATCHES = 1000
const MAX_TREE_OVERFLOWS = 3
const invalidatedTrees = new Set<string>()
let pendingTree:
  | {
      appId: string
      events: DevtoolsRpcEvent[]
      overflowed: boolean
      removals: Map<string, number>
    }
  | undefined
let treeOverflows: { appId: string; count: number } | undefined
const lastUpdatedAt = ref<number>()
const capabilities = ref<DevtoolsCapabilitiesMessage>({ openInEditor: false })
const selectedApp = computed(
  () => apps.value.find((app) => app.id === selectedAppId.value) ?? apps.value[0],
)
const componentsById = computed(() => {
  const map = new Map<string, ComponentSnapshot>()
  for (const component of components.value) map.set(component.id, component)
  return map
})
const selectedComponent = computed(() =>
  selectedComponentId.value ? componentsById.value.get(selectedComponentId.value) : undefined,
)
const pageCount = computed(() => {
  if (!apps.value.length) return 0
  return Math.max(routerSnapshot.value.routes.length, 1)
})
const reactivityGraphEnabled = computed(() =>
  supportsReactivityGraphVueVersion(selectedApp.value?.version),
)
const openInEditorAvailable = computed(() => capabilities.value.openInEditor)

// Standalone consumers without a router keep the original eager behavior.
let componentPageActive = true
let runtimeEventsReady = false
let refreshAfterInitialSnapshot = false
const initialTimelineLayers = new Map<string, DevtoolsRpcEvent>()

const connection = createDevtoolsConnection({
  refresh: refreshData,
  onRuntimeChanged: resetFrameScopedState,
  onDisconnect() {
    runtimeEventsReady = false
    refreshAfterInitialSnapshot = false
    initialTimelineLayers.clear()
    invalidateRefresh()
    discardPendingTimelineEvents()
    cancelTimelinePageSync()
    capabilities.value = { openInEditor: false }
  },
})
const {
  connected,
  error,
  frames,
  activeFrameId,
  getRpcClient,
  getViteRpcClient,
  selectFrame,
  scheduleConnectionRetry,
  scheduleConnectionHealthCheck,
  disconnectRpcClient,
  clearConnectionRetryTimer,
  listenRuntimeEvents,
} = connection
const {
  timeline,
  timelineLayers,
  timelineRecording,
  disabledTimelineLayerIds,
  selectedTimelineLayerId,
  clearTimelineEvents,
  toggleTimelineRecording,
  inspectTimelineEvent,
  toggleTimelineLayerEnabled,
  isTimelineLayerEnabled,
  selectTimelineLayer,
  syncTimelineSettings,
  setTimelinePageOpen,
  syncTimelinePage,
  cancelTimelinePageSync,
  formatTime,
  discardPendingTimelineEvents,
  handleTimelineEvent,
  resetTimeline,
} = createDevtoolsTimeline(getRpcClient)
const componentInspecting = ref(false)
const componentTreeLoader = createComponentTreeLoader({
  getClient: getRpcClient,
  getAppId: () => selectedAppId.value,
  getParentId: (id) => componentsById.value.get(id)?.parentId,
  apply: applyComponentTreePatches,
  onError: (err) => {
    error.value = formatCommandError(err, 'Unable to expand component tree node')
  },
})
watch([selectedAppId, runtimeVersion], () => componentTreeLoader.cancel(), { flush: 'sync' })
const {
  componentState,
  componentStateLoading,
  expandedValues,
  inspectorInvalidations,
  fetchComponentState,
  discardComponentStateRead,
  resetComponentStateRequests,
  fetchInspectorState,
  selectInspectorNode,
  showMoreComponentStateEntries,
  expandEntryValue,
  storeStateEntryAsGlobal,
  isComputedStateEntry,
  recomputeStateEntry,
  editComponentState,
  deleteComponentState,
  addComponentStateEntry,
  executeCustomStateAction,
  getEntryKey,
  getEntryValue,
  clearExpandedValues,
  touchInspectorInvalidation,
  formatValue,
} = createDevtoolsState({
  getRpcClient,
  runtimeVersion,
  selectedAppId,
  selectedComponentId,
  error,
  assertCommandSucceeded,
})

watch(
  selectedApp,
  (app) => {
    if (app && app.id !== selectedAppId.value) selectedAppId.value = app.id
  },
  { immediate: true },
)

watch(components, (nodes) => {
  if (!selectedComponentId.value || !componentsById.value.has(selectedComponentId.value)) {
    explicitSelectionToken = undefined
    selectedComponentId.value = nodes[0]?.id
  }
})

const { settings } = useDevtoolsSettings()
watch([connected, () => settings.highlightUpdates], ([isConnected, highlightUpdates]) => {
  if (!isConnected) return
  void getRpcClient()
    ?.command({
      type: 'components:setHighlightUpdates',
      payload: { enabled: highlightUpdates },
    })
    .catch(() => {})
})

// Counting walks every mounted instance. Only subscribe while Overview is mounted.
export function useOverviewComponentCount() {
  const count = ref<number>()
  const status = ref<'loading' | 'ready' | 'error' | 'disconnected'>('loading')
  const retryCount = ref(0)
  watch(
    [apps, runtimeVersion, connected, retryCount],
    async ([current, version, isConnected], [previous, previousVersion], onCleanup) => {
      const ids = new Set(current.map((app) => app.id))
      const sameApps = (list: AppSnapshot[]) =>
        list.length === ids.size && list.every((app) => ids.has(app.id))
      if (!isConnected || version !== previousVersion || !previous || !sameApps(previous))
        count.value = undefined
      if (!isConnected) {
        status.value = 'disconnected'
        return
      }
      if (!current.length) {
        count.value = 0
        status.value = 'ready'
        return
      }
      status.value = 'loading'
      let stale = false
      onCleanup(() => {
        stale = true
      })
      const snapshot = await getRpcClient()
        ?.query({ type: 'apps:snapshot' })
        .catch(() => undefined)
      if (stale || !connected.value || version !== runtimeVersion.value || apps.value !== current)
        return
      if (!snapshot || !sameApps(snapshot.apps)) {
        status.value = 'error'
        return
      }
      count.value = snapshot.apps.reduce((sum, app) => sum + app.componentCount, 0)
      status.value = 'ready'
    },
    { immediate: true },
  )
  return { count, status, retry: () => retryCount.value++ }
}

export function useDevtoolsClient() {
  return {
    apps,
    components,
    componentRoutePath,
    componentTreeTruncated,
    componentState,
    componentStateLoading,
    componentInspecting,
    connected,
    addComponentStateEntry,
    deleteComponentState,
    error,
    expandedValues,
    frames,
    activeFrameId,
    inspectors,
    inspectorInvalidations,
    lastUpdatedAt,
    loading,
    plugins,
    pageCount,
    reactivityGraphEnabled,
    routerSnapshot,
    runtimeVersion,
    selectedApp,
    selectedAppId,
    selectedComponent,
    selectedComponentId,
    selectedTimelineLayerId,
    timeline,
    disabledTimelineLayerIds,
    timelineLayers,
    timelineRecording,
    callInspectorAction,
    callInspectorNodeAction,
    openInEditorAvailable,
    clearExpandedValues,
    editComponentState,
    expandComponentTreeNode,
    isComponentTreeNodeExpanding: componentTreeLoader.isExpanding,
    cancelComponentTreeExpansion: componentTreeLoader.cancel,
    expandEntryValue,
    fetchInspectorState,
    fetchInspectorTree,
    formatTime,
    formatValue,
    getMatchedRoutes,
    getEntryKey,
    getEntryValue,
    getSelectedComponentRenderCode,
    highlightComponent,
    inspectSelectedComponentDom,
    openSelectedComponentInEditor,
    openFileInEditor,
    navigateRoute,
    updatePluginSetting,
    executeCustomStateAction,
    cancelComponentInspection,
    clearTimelineEvents,
    refreshData,
    inspectComponentInPage,
    inspectTimelineEvent,
    isTimelineLayerEnabled,
    scrollToSelectedComponent,
    selectApp,
    selectComponent,
    persistSelectedComponent,
    restorePreferredComponent,
    selectFrame,
    selectInspectorNode,
    selectTimelineLayer,
    setTimelinePageOpen,
    showMoreComponentStateEntries,
    storeStateEntryAsGlobal,
    isComputedStateEntry,
    recomputeStateEntry,
    toggleTimelineLayerEnabled,
    toggleTimelineRecording,
    unhighlightComponent,
  }
}

export function setComponentPageActive(active: boolean) {
  if (componentPageActive === active) return
  componentPageActive = active
  // A read started before a skipped invalidation cannot satisfy the next refresh.
  // Keep in-flight edits and the user's entry limit across page changes.
  discardComponentStateRead()
  if (!active) {
    invalidatedTrees.clear()
    pendingTree = undefined
    componentTreeLoader.cancel()
    return
  }
  // Patches may have been skipped. A new refresh supersedes an in-flight
  // background snapshot, including one started before the first connection.
  if (connected.value || loading.value) void refreshData()
}

// Search the live tree, then load the missing paths through the normal paged
// loader so clearing the filter never leaves a partially populated branch.
export function useComponentTreeSearch(filter: Ref<string>, favorites?: Ref<ReadonlySet<string>>) {
  watch(
    [filter, componentTreeSnapshotCount, selectedAppId, connected],
    ([text, count, appId, isConnected], [previousText, previousCount], onCleanup) => {
      if (!componentTreeTruncated.value || !appId || !isConnected) return
      // App and connection changes cancel stale work until the next snapshot commits.
      if (count === previousCount && text === previousText) return
      const { positive, negative } = parseComponentFilter(text)
      const terms = [...positive, ...negative.map((term) => ({ ...term, negative: true }))]
      if (!terms.length) return
      let stale = false
      const timer = setTimeout(async () => {
        const result = await getRpcClient()
          ?.query({
            type: 'components:search',
            appId,
            payload: {
              filter: positive[0]?.value ?? '',
              includeAncestors: true,
              terms,
              favoriteKeys:
                favorites && terms.some((term) => term.field === 'favorite')
                  ? [...favorites.value]
                  : undefined,
            },
          })
          .catch(() => undefined)
        if (stale || !result || result.appId !== appId) return
        const loaded = new Set(components.value.map((node) => node.id))
        const parents = new Set<string>()
        for (const node of result.nodes) {
          if (node.parentId && !loaded.has(node.id)) parents.add(node.parentId)
        }
        for (const id of parents) {
          if (stale) return
          if (!componentsById.value.has(id)) continue
          await componentTreeLoader.expand(id)
        }
      }, 150)
      onCleanup(() => {
        stale = true
        clearTimeout(timer)
      })
    },
  )
  return computed(() =>
    componentTreeTruncated.value
      ? 'Tree partially loaded. Expand branches to search more components.'
      : 'No matching components',
  )
}

export function startDevtoolsClient() {
  connection.start()
}

export function stopDevtoolsClient() {
  connection.stop()
}

function invalidateRefresh() {
  refreshVersion++
  treeOverflows = undefined
  invalidatedTrees.clear()
  pendingTree = undefined
  loading.value = false
  connected.value = false
  explicitSelectionToken = undefined
  runtimeVersion.value++
}

async function refreshData() {
  componentTreeLoader.cancel()
  pendingTree = undefined
  const version = ++refreshVersion
  const requestedAppId = selectedAppId.value
  const isCurrent = () => version === refreshVersion && requestedAppId === selectedAppId.value
  const client = getRpcClient()
  if (!client) {
    connected.value = false
    apps.value = []
    components.value = []
    componentTreeTruncated.value = false
    inspectors.value = []
    plugins.value = []
    routerSnapshot.value = emptyRouterSnapshot
    resetComponentStateRequests()
    error.value = 'Waiting for host runtime'
    loading.value = false
    scheduleConnectionRetry()
    return
  }

  attachRuntimeEvents(client)
  // Every connect, reconnect, page reload and frame switch refreshes, and each may reach a
  // runtime that does not know this client yet.
  void syncTimelinePage(client)
  loading.value = true
  try {
    const [appSnapshot, nextCapabilities, pluginSnapshot] = await Promise.all([
      client.query({ type: 'apps:snapshot', payload: { includeComponentCount: false } }),
      client
        .query({ type: 'devtools:capabilities' })
        .catch((): DevtoolsCapabilitiesMessage => ({ openInEditor: false })),
      client.query({ type: 'plugins:snapshot' }),
    ])
    if (!isCurrent()) return
    const appId = appSnapshot.apps.some((app) => app.id === requestedAppId)
      ? requestedAppId
      : appSnapshot.apps[0]?.id
    // Live changes can overtake the tree, a slower inspector, or selection restoration.
    if (componentPageActive && appId)
      pendingTree = { appId, events: [], overflowed: false, removals: new Map() }
    const [componentSnapshot, nextRouter, inspectorSnapshot] = await Promise.all([
      componentPageActive ? queryComponentTree(client, appId) : undefined,
      fetchRouterSnapshot(client, appId),
      fetchInspectorsSnapshot(client, appId),
    ])
    if (!isCurrent()) return

    let incompleteParents: string[] = []
    const selection = selectedComponent.value
    if (
      componentPageActive &&
      componentSnapshot &&
      selection &&
      selection.appId === appId &&
      nextCapabilities.pagedComponentTree &&
      !componentSnapshot.nodes.some((node) => node.id === selection.id)
    ) {
      incompleteParents = await restoreSelectedPath(componentSnapshot.nodes, selection, isCurrent)
      if (!isCurrent()) return
    }

    // Commit one consistent snapshot; no awaited work may publish an older selection.
    apps.value = appSnapshot.apps
    selectedAppId.value = appId
    if (componentPageActive && componentSnapshot && !(appId && invalidatedTrees.has(appId))) {
      commitComponentTree(componentSnapshot)
      for (const id of incompleteParents) void componentTreeLoader.expand(id)
    }
    capabilities.value = nextCapabilities
    routerSnapshot.value = nextRouter
    plugins.value = pluginSnapshot.plugins
    inspectors.value = inspectorSnapshot.inspectors
    connected.value = true
    error.value = undefined
    lastUpdatedAt.value = Date.now()
    runtimeEventsReady = true
    for (const event of initialTimelineLayers.values()) handleTimelineEvent(event)
    initialTimelineLayers.clear()
    if (refreshAfterInitialSnapshot) {
      refreshAfterInitialSnapshot = false
      queueMicrotask(() => {
        if (runtimeEventsReady && getRpcClient() === client) void refreshData()
      })
    }
    void syncTimelineSettings(client)
    clearConnectionRetryTimer()
    scheduleConnectionHealthCheck()
    if (componentPageActive && selectedComponentId.value)
      void fetchComponentState(selectedComponentId.value)
  } catch (err) {
    if (!isCurrent()) return
    error.value = err instanceof Error ? err.message : String(err)
    disconnectRpcClient()
    scheduleConnectionRetry()
  } finally {
    if (version === refreshVersion) {
      pendingTree = undefined
      loading.value = false
      const appId = selectedAppId.value
      if (componentPageActive && appId && invalidatedTrees.has(appId))
        void refreshInvalidatedTree(client, appId)
      invalidatedTrees.clear()
    }
  }
}

function queryComponentTree(client: DevtoolsRpcClient, appId?: string) {
  // Defer wide levels to the existing 256-node expansion pages.
  return client.query({
    type: 'components:treeSnapshot',
    appId,
    payload: { maxInitialNodes: 1024 },
  })
}

function commitComponentTree(snapshot: ComponentTreeSnapshotMessage) {
  // An older transport batch may arrive while a newer snapshot is waiting to commit.
  const tree = pendingTree
  pendingTree = undefined
  const patches =
    tree?.events.flatMap((event) =>
      event.version != null && snapshot.version != null && event.version <= snapshot.version
        ? []
        : (event.patches ?? []),
    ) ?? []
  if (tree?.overflowed) {
    for (const [id, version] of tree.removals) {
      if (snapshot.version == null || version > snapshot.version) patches.push({ op: 'remove', id })
    }
  } else treeOverflows = undefined
  components.value = patchComponentTree(snapshot.nodes, patches)
  componentTreeTruncated.value = snapshot.truncated === true
  componentTreeSnapshotCount.value++
}

// Backpressure can skip a render without changing the app list. Refresh only
// this tree, replaying live patches that overtake the snapshot or its pages.
async function refreshInvalidatedTree(client: DevtoolsRpcClient, appId: string) {
  const tree = {
    appId,
    events: [] as DevtoolsRpcEvent[],
    overflowed: false,
    removals: new Map<string, number>(),
  }
  invalidatedTrees.delete(appId)
  pendingTree = tree
  const isCurrent = () =>
    pendingTree === tree && selectedAppId.value === appId && componentPageActive
  componentTreeLoader.cancel()
  try {
    const snapshot = await queryComponentTree(client, appId)
    if (!isCurrent()) return
    const selection = selectedComponent.value
    const incomplete =
      selection &&
      capabilities.value.pagedComponentTree &&
      !snapshot.nodes.some((node) => node.id === selection.id)
        ? await restoreSelectedPath(snapshot.nodes, selection, isCurrent)
        : []
    if (!isCurrent()) return
    if (invalidatedTrees.has(appId)) {
      void refreshInvalidatedTree(client, appId)
      return
    }
    commitComponentTree(snapshot)
    lastUpdatedAt.value = Date.now()
    discardComponentStateRead()
    if (selectedComponent.value) void fetchComponentState(selectedComponent.value.id)
    for (const id of incomplete) void componentTreeLoader.expand(id)
  } catch (err) {
    if (isCurrent()) error.value = formatCommandError(err, 'Unable to refresh the component tree')
  } finally {
    if (pendingTree === tree) pendingTree = undefined
  }
}

// Follow either the prior tree or a fresh ancestor-inclusive search result.
// Only publish nodes confirmed by fresh expansion pages.
async function restoreSelectedPath(
  nodes: ComponentSnapshot[],
  selection: ComponentSnapshot,
  isCurrent: () => boolean,
  source = components.value,
) {
  const selectedId = selectedComponentId.value
  const previous = new Map(source.map((node) => [node.id, node]))
  const visible = new Map(nodes.map((node) => [node.id, node]))
  const path: string[] = []
  let current = selection
  while (!visible.has(current.id)) {
    const parent = current.parentId && previous.get(current.parentId)
    if (!parent) return []
    path.push(current.id)
    previous.delete(current.id)
    current = parent
  }

  const incompleteParents: string[] = []
  let parent = visible.get(current.id)!
  for (const id of path.reverse()) {
    const start = nodes.length
    let target: ComponentSnapshot | undefined
    const loader = createComponentTreeLoader({
      getClient: getRpcClient,
      getAppId: () =>
        isCurrent() && componentPageActive && selectedComponentId.value === selectedId
          ? selection.appId
          : undefined,
      apply(patches) {
        for (const patch of patches) {
          if (patch.op !== 'insert') continue
          // Keep earlier siblings in page order when the global loader resumes.
          nodes.push(patch.node)
          if (patch.node.id === id) target = patch.node
        }
        if (target) loader.cancel()
      },
      // A missing or expired branch falls back to the refreshed tree.
      onError: () => {},
    })
    await loader.expand(parent.id)
    if (!target) {
      if (nodes.length > start) incompleteParents.push(parent.id)
      break
    }
    if (parent.childCount == null || parent.childCount > nodes.length - start)
      incompleteParents.push(parent.id)
    parent = target
  }
  return incompleteParents
}

async function fetchRouterSnapshot(
  client: DevtoolsRpcClient,
  appId: string | undefined,
): Promise<RouterSnapshotMessage> {
  try {
    return await client.query({
      type: 'router:snapshot',
      appId,
    })
  } catch {
    return { ...emptyRouterSnapshot, appId }
  }
}

async function getMatchedRoutes(path: string): Promise<RouterRouteRecordSnapshot[]> {
  const client = getRpcClient()
  if (!client) return []

  try {
    const result = await client.query({
      type: 'router:matchedRoutes',
      appId: selectedAppId.value,
      payload: { path },
    })
    return result.routes ?? []
  } catch {
    return []
  }
}

let routerRefreshVersion = 0

async function refreshRouterSnapshot(client: DevtoolsRpcClient) {
  const requestVersion = ++routerRefreshVersion
  const version = refreshVersion
  const appId = selectedAppId.value
  const snapshot = await fetchRouterSnapshot(client, appId)
  if (
    requestVersion === routerRefreshVersion &&
    version === refreshVersion &&
    appId === selectedAppId.value
  )
    routerSnapshot.value = snapshot
}

async function navigateRoute(path: string) {
  const client = getRpcClient()
  if (!client) return
  const appId = selectedAppId.value
  const version = refreshVersion
  const isCurrent = () => version === refreshVersion && appId === selectedAppId.value
  const result = await client.command({
    type: 'router:navigate',
    appId,
    payload: { path },
  })
  if (!isCurrent()) return
  assertCommandSucceeded(result, 'Unable to navigate route')
  await refreshRouterSnapshot(client)
}

function resetFrameScopedState() {
  runtimeEventsReady = false
  refreshAfterInitialSnapshot = false
  initialTimelineLayers.clear()
  invalidateRefresh()
  apps.value = []
  components.value = []
  componentTreeTruncated.value = false
  inspectors.value = []
  inspectorInvalidations.value = {}
  plugins.value = []
  routerSnapshot.value = emptyRouterSnapshot
  selectedAppId.value = undefined
  selectedComponentId.value = undefined
  resetTimeline()
}

let refreshScheduled = false

function scheduleRefreshData() {
  if (refreshScheduled) return
  refreshScheduled = true
  queueMicrotask(() => {
    refreshScheduled = false
    if (!connected.value || !runtimeEventsReady) return
    void refreshData()
  })
}

function attachRuntimeEvents(client: DevtoolsRpcClient) {
  listenRuntimeEvents(client, (event) => {
    if (event.type === 'components:treeInvalidated') {
      if (!componentPageActive || !event.appId) return
      if (loading.value) invalidatedTrees.add(event.appId)
      else if (runtimeEventsReady && event.appId === selectedAppId.value)
        void refreshInvalidatedTree(client, event.appId)
      return
    }
    if (!runtimeEventsReady) {
      // Before the first snapshot, retain only plugin discovery notifications.
      // Tree patches remain ignored, matching the previous late subscription.
      if (
        event.type === 'apps:changed' ||
        event.type === 'plugin:setup' ||
        event.type === 'inspectors:changed'
      )
        refreshAfterInitialSnapshot = true
      if (event.type === 'timeline:layerAdded' && event.layerId)
        initialTimelineLayers.set(event.layerId, event)
      return
    }
    handleTimelineEvent(event)

    if (event.type === 'components:treePatched') {
      if (!componentPageActive || !event.appId) return
      const tree = pendingTree
      if (event.patches && tree?.appId === event.appId && !invalidatedTrees.has(event.appId)) {
        // Preserve removals on both sides of the limit so a fallback snapshot
        // cannot bring back a component that has since been unmounted.
        for (const patch of event.patches) {
          if (patch.op !== 'remove' && patch.op !== 'insert') continue
          if (event.version == null) continue
          const id = patch.op === 'insert' ? patch.node.id : patch.id
          const previous = tree.removals.get(id)
          // Coalesced remove/insert patches share a version, so their order breaks ties.
          if (previous != null && previous > event.version) continue
          if (patch.op === 'remove') tree.removals.set(id, event.version)
          // KeepAlive can reinsert the same component after deactivation.
          else if (previous != null) tree.removals.delete(id)
        }
        if (!tree.overflowed) {
          if (tree.events.length < MAX_TREE_PATCH_BATCHES) tree.events.push(event)
          else {
            tree.overflowed = true
            tree.events.length = 0
            if (treeOverflows?.appId !== event.appId)
              treeOverflows = { appId: event.appId, count: 0 }
            // Stop retrying before another refresh cancels the user's expansion.
            if (++treeOverflows.count < MAX_TREE_OVERFLOWS) invalidatedTrees.add(event.appId)
          }
        }
      }
      if (event.appId !== selectedAppId.value) return
      componentTreeLoader.observe(event.patches ?? [])
      applyComponentTreePatches(event.patches ?? [])
      lastUpdatedAt.value = Date.now()
      return
    }

    if (event.type === 'components:stateInvalidated') {
      if (!componentPageActive) return
      const componentId = event.componentId
      if (
        componentId &&
        componentId === selectedComponentId.value &&
        event.appId === selectedAppId.value
      )
        void fetchComponentState(componentId, event.version)
      return
    }

    if (event.type === 'apps:changed') {
      scheduleRefreshData()
      return
    }

    if (event.type === 'plugin:setup' || event.type === 'inspectors:changed') {
      scheduleRefreshData()
      return
    }

    if (event.appId && event.appId !== selectedAppId.value) return

    if (event.type === 'inspectors:treeInvalidated' && event.inspectorId) {
      touchInspectorInvalidation(event.inspectorId, 'tree')
      // Vue Router invalidates its inspector tree after page-side navigation.
      // Pages consumes a separate snapshot and must refresh it as well.
      if (event.inspectorId.startsWith('router-inspector:')) void refreshRouterSnapshot(client)
    }

    if (event.type === 'inspectors:stateInvalidated' && event.inspectorId) {
      touchInspectorInvalidation(event.inspectorId, 'state', event.nodeId)
    }
  })
}

function applyComponentTreePatches(patches: ComponentTreePatch[]) {
  components.value = patchComponentTree(components.value, patches)
}

async function fetchInspectorsSnapshot(
  client: DevtoolsRpcClient,
  appId: string | undefined,
): Promise<InspectorsSnapshotResult> {
  try {
    return await client.query({
      type: 'inspectors:list',
      appId,
    })
  } catch {
    return { inspectors: [] }
  }
}

async function fetchInspectorTree(
  inspectorId: string,
  filter = '',
): Promise<CustomInspectorTreeNode[]> {
  const client = getRpcClient()
  if (!client) return []

  const snapshot = await client.query({
    type: 'inspectors:treeSnapshot',
    appId: selectedAppId.value,
    payload: {
      inspectorId,
      filter,
    },
  })

  return snapshot.rootNodes ?? []
}

async function updatePluginSetting(pluginId: string, key: string, value: unknown) {
  const client = getRpcClient()
  if (!client) return

  const result = await client.command({
    type: 'plugins:updateSetting',
    payload: { pluginId, key, value },
  })
  assertCommandSucceeded(result, 'Unable to update plugin setting')

  plugins.value = plugins.value.map((plugin) =>
    plugin.id === pluginId
      ? {
          ...plugin,
          settingValues: {
            ...plugin.settingValues,
            [key]: value,
          },
        }
      : plugin,
  )
}

async function callInspectorAction(inspectorId: string, actionIndex: number) {
  const client = getRpcClient()
  if (!client) return

  const result = await client.command({
    type: 'inspectors:callAction',
    appId: selectedAppId.value,
    payload: {
      inspectorId,
      actionIndex,
    },
  })
  assertCommandSucceeded(result, 'Unable to run inspector action')
}

async function callInspectorNodeAction(inspectorId: string, nodeId: string, actionIndex: number) {
  const client = getRpcClient()
  if (!client || !nodeId) return

  const result = await client.command({
    type: 'inspectors:callNodeAction',
    appId: selectedAppId.value,
    payload: {
      inspectorId,
      nodeId,
      actionIndex,
    },
  })
  assertCommandSucceeded(result, 'Unable to run inspector node action')
}

async function inspectComponentInPage(): Promise<ComponentInspectionResult | undefined> {
  const client = getRpcClient()
  if (!client) return

  componentInspecting.value = true

  try {
    const result = await client.query({
      type: 'components:inspect',
    })
    if (!result) return

    if (result.appId !== selectedAppId.value) {
      selectedAppId.value = result.appId
      componentState.value = undefined
      clearExpandedValues()
      await refreshData()
    }

    if (result.nodes) {
      applyComponentTreePatches(
        result.nodes.map((node) => ({
          op: 'insert' as const,
          parentId: node.parentId,
          node,
        })),
      )
    }
    selectComponent(result.componentId)
    return result
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    componentInspecting.value = false
  }
}

async function highlightComponent(componentId: string) {
  const client = getRpcClient()
  if (!client) return

  await client
    .command({
      type: 'components:highlight',
      appId: selectedAppId.value,
      payload: { componentId },
    })
    .catch(() => {})
}

async function unhighlightComponent() {
  const client = getRpcClient()
  await client?.command({ type: 'components:unhighlight' }).catch(() => {})
}

async function scrollToSelectedComponent() {
  const client = getRpcClient()
  const componentId = selectedComponentId.value
  if (!client || !componentId) return

  const result = await client.command({
    type: 'components:scrollTo',
    appId: selectedAppId.value,
    payload: { componentId },
  })
  assertCommandSucceeded(result, 'Unable to scroll to component')
}

async function inspectSelectedComponentDom() {
  const client = getRpcClient()
  const componentId = selectedComponentId.value
  if (!client || !componentId) return

  const result = await client.command({
    type: 'components:inspectDom',
    appId: selectedAppId.value,
    payload: { componentId },
  })
  assertCommandSucceeded(result, 'Unable to inspect DOM')
}

async function getSelectedComponentRenderCode(): Promise<string | undefined> {
  const client = getRpcClient()
  const componentId = selectedComponentId.value
  if (!client || !componentId) return

  const code = await client.query({
    type: 'components:getRenderCode',
    appId: selectedAppId.value,
    payload: { componentId },
  })

  if (!code) {
    error.value = 'No render code available for this component'
    return
  }

  return code
}

async function openSelectedComponentInEditor() {
  const file = selectedComponent.value?.file
  if (!file) {
    error.value = 'No source file available for this component'
    return
  }

  await openFileInEditor(file)
}

async function openFileInEditor(file: string) {
  if (!openInEditorAvailable.value) return

  const rpc = await getViteRpcClient()
  await callViteRpc(rpc, 'vite:core:open-in-editor', file)
}

async function cancelComponentInspection() {
  const client = getRpcClient()
  componentInspecting.value = false
  await client?.command({ type: 'components:cancelInspect' })
}

function callViteRpc(rpc: DevToolsRpcClient, name: string, ...args: unknown[]) {
  return (rpc.call as (name: string, ...args: unknown[]) => Promise<unknown>)(name, ...args)
}

function assertCommandSucceeded(result: { status: 0 | 1; error?: unknown }, fallback: string) {
  if (result.status === 1) return
  const message = formatCommandError(result.error, fallback)
  error.value = message
  throw new Error(message)
}

function formatCommandError(value: unknown, fallback: string): string {
  if (value == null) return fallback
  if (value instanceof Error) return value.message
  if (typeof value === 'string') return value

  try {
    return JSON.stringify(value)
  } catch {
    return fallback
  }
}

async function restorePreferredComponent(
  key: string,
  keepValidSelection: boolean,
  isCurrentScope: () => boolean,
) {
  if (keepValidSelection && explicitSelectionToken) return
  const loaded = findPreferredComponent(components.value, key)
  if (loaded) return selectComponent(loaded.id)

  // Persisted keys contain [file, name], not a runtime-specific instance id.
  let filter: string
  try {
    const parts: unknown = JSON.parse(key)
    if (!Array.isArray(parts) || typeof parts[1] !== 'string' || !parts[1]) return
    filter = typeof parts[0] === 'string' && parts[0] ? parts[0] : parts[1]
  } catch {
    return
  }
  const appId = selectedAppId.value
  const client = getRpcClient()
  if (!client || !appId || !capabilities.value.pagedComponentTree) return
  const token = explicitSelectionToken
  const version = runtimeVersion.value
  const isCurrent = () =>
    version === runtimeVersion.value &&
    isCurrentScope() &&
    selectedAppId.value === appId &&
    explicitSelectionToken === token &&
    getRpcClient() === client
  const result = await client
    .query({
      type: 'components:search',
      appId,
      payload: { filter, includeAncestors: true },
    })
    .catch(() => undefined)
  if (!isCurrent() || result?.appId !== appId) return
  const target = findPreferredComponent(result.nodes, key)
  if (!target) return

  const nodes = components.value.slice()
  const start = nodes.length
  const incompleteParents = await restoreSelectedPath(nodes, target, isCurrent, result.nodes)
  if (!isCurrent()) return
  const inserted = nodes
    .slice(start)
    .map((node) => ({ op: 'insert' as const, parentId: node.parentId, node }))
  applyComponentTreePatches(inserted)
  if (components.value.some((entry) => entry.id === target.id)) selectComponent(target.id)
  for (const id of incompleteParents) void componentTreeLoader.expand(id)
}

function persistSelectedComponent(componentId: string) {
  const app = selectedApp.value
  const component = components.value.find((item) => item.id === componentId)
  if (!app || !component) return
  persistComponentSelection(`${app.id}:${app.name}`, componentRoutePath.value, component)
}

function selectComponent(componentId: string) {
  explicitSelectionToken = {}
  selectedComponentId.value = componentId
}

function selectApp(appId: string) {
  selectedAppId.value = appId
  selectedComponentId.value = undefined
  components.value = []
  componentTreeTruncated.value = false
  inspectors.value = []
  routerSnapshot.value = emptyRouterSnapshot
  clearTimelineEvents()
  void refreshData()
}

async function expandComponentTreeNode(componentId: string) {
  if (capabilities.value.pagedComponentTree) return componentTreeLoader.expand(componentId)
  const client = getRpcClient()
  if (!client || !selectedAppId.value) return
  const result = await client.command({
    type: 'components:expandTreeNode',
    appId: selectedAppId.value,
    payload: { componentId },
  })
  assertCommandSucceeded(result, 'Unable to expand component tree node')
}
