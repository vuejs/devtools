import type { EncodedValue } from '@vue/devtools-kit'
import type { DevtoolsRpcClient, DevtoolsRpcEvent } from '@vue/devtools-kit/client'
import { ref, shallowRef, watch } from 'vue'

export interface TimelineEntry {
  id: number
  type: string
  time: number
  label: string
  appId?: string
  pluginId?: string
  layerId?: string
  title?: string
  subtitle?: string
  data?: EncodedValue
  meta?: EncodedValue
  groupId?: number
  logType?: 'default' | 'warning' | 'error'
  all?: boolean
  dropped?: number
  coalesced?: number
}

export interface TimelineLayerEntry {
  id: string
  label: string
  appId?: string
  pluginId?: string
  color?: number
}

interface TimelineRpcEvent extends Omit<DevtoolsRpcEvent, 'type'> {
  type: 'timeline:eventAdded' | 'timeline:eventsLimited'
  dropped?: number
  coalesced?: number
}

const TIMELINE_BATCH_SIZE = 250
const TIMELINE_HISTORY_LIMIT = 5_000
const TIMELINE_PENDING_LIMIT = 5_000
const TIMELINE_PAGE_RETRY_INTERVAL = 1_000
const TIMELINE_SETTINGS_STORAGE = 'vue-devtools-next:timeline-settings'

const timeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})

interface StoredTimelineSettings {
  recording: boolean
  disabledLayerIds: string[]
  selectedLayerId: string
}

export function createDevtoolsTimeline(getRpcClient: () => DevtoolsRpcClient | undefined) {
  const initialTimelineSettings = readTimelineSettings()
  const timeline = shallowRef<TimelineEntry[]>([])
  const timelineLayers = shallowRef<TimelineLayerEntry[]>([])
  const timelineRecording = ref(initialTimelineSettings.recording)
  const disabledTimelineLayerIds = shallowRef<Set<string>>(
    new Set(initialTimelineSettings.disabledLayerIds),
  )
  const selectedTimelineLayerId = ref(initialTimelineSettings.selectedLayerId)
  // `crypto.randomUUID` is missing on insecure origins such as a LAN dev server.
  const clientId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  let timelinePageOpen = false
  let timelinePageRevision = 0
  let timelinePageRetryTimer: ReturnType<typeof setTimeout> | undefined
  let eventSeed = 0
  let timelineQueueGeneration = 0
  let timelineFlushPending = false
  const pendingTimelineEvents: Array<TimelineRpcEvent | undefined> = []
  let pendingHead = 0
  let pendingCount = 0
  let pendingDropped = 0

  const layerIds = new Set<string>()

  watch([timelineRecording, disabledTimelineLayerIds, selectedTimelineLayerId], () => {
    writeTimelineSettings({
      recording: timelineRecording.value,
      disabledLayerIds: [...disabledTimelineLayerIds.value],
      selectedLayerId: selectedTimelineLayerId.value,
    })
  })

  function handleTimelineEvent(event: DevtoolsRpcEvent) {
    if (event.type === 'timeline:layerAdded' && event.layerId) {
      upsertTimelineLayer({
        id: event.layerId,
        label: event.label ?? formatTimelineLayerLabel(event.layerId),
        appId: event.appId,
        pluginId: event.pluginId,
        color: event.color,
      })
    }

    if (
      (event.type === 'timeline:eventAdded' ||
        (event.type as string) === 'timeline:eventsLimited') &&
      event.layerId &&
      timelineRecording.value &&
      isTimelineLayerEnabled(event.layerId)
    )
      enqueueTimelineEvent(event as TimelineRpcEvent)
  }

  function resetTimeline() {
    timeline.value = []
    timelineLayers.value = []
    layerIds.clear()
    eventSeed = 0
    discardPendingTimelineEvents()
  }

  function enqueueTimelineEvent(event: TimelineRpcEvent) {
    if (pendingCount === TIMELINE_PENDING_LIMIT) {
      const removed = pendingTimelineEvents[pendingHead]
      pendingDropped += removed?.type === 'timeline:eventsLimited' ? (removed.dropped ?? 0) : 1
      pendingTimelineEvents[pendingHead] = event
      pendingHead = (pendingHead + 1) % TIMELINE_PENDING_LIMIT
    } else {
      pendingTimelineEvents[(pendingHead + pendingCount) % TIMELINE_PENDING_LIMIT] = event
      pendingCount++
    }
    scheduleFlush()
  }

  function scheduleFlush() {
    if (timelineFlushPending) return
    timelineFlushPending = true
    const generation = timelineQueueGeneration
    scheduleTimelineTask(() => {
      if (generation !== timelineQueueGeneration || !timelineRecording.value) return
      timelineFlushPending = false
      flushTimelineEvents()
    })
  }

  function flushTimelineEvents() {
    const batch: TimelineRpcEvent[] = []
    if (pendingDropped) {
      batch.push({
        type: 'timeline:eventsLimited',
        time: Date.now(),
        layerId: 'timeline',
        dropped: pendingDropped,
        subtitle: 'Client pending queue limit reached',
      })
      pendingDropped = 0
    }
    while (pendingCount && batch.length < TIMELINE_BATCH_SIZE) {
      batch.push(pendingTimelineEvents[pendingHead]!)
      pendingTimelineEvents[pendingHead] = undefined
      pendingHead = (pendingHead + 1) % TIMELINE_PENDING_LIMIT
      pendingCount--
    }
    if (!batch.length) return

    let newLayers: TimelineLayerEntry[] | undefined
    const appended: TimelineEntry[] = []
    for (const event of batch) {
      const layerId = event.layerId
      if (!layerId || !isTimelineLayerEnabled(layerId)) continue
      if (!layerIds.has(layerId)) {
        layerIds.add(layerId)
        newLayers ??= []
        newLayers.push({
          id: layerId,
          label: formatTimelineLayerLabel(layerId),
          appId: event.appId,
          pluginId: event.pluginId,
        })
      }
      const limited = event.type === 'timeline:eventsLimited'
      const dropped = event.dropped ?? 0
      const coalesced = event.coalesced ?? 0
      const limitLabel = limited ? formatTimelineLimitLabel(dropped, coalesced) : undefined
      appended.push({
        id: eventSeed++,
        type: event.type,
        time: event.time ?? Date.now(),
        label: limitLabel ?? event.title ?? event.type.replaceAll(':', ' '),
        appId: event.appId,
        pluginId: event.pluginId,
        layerId,
        title: limitLabel ?? event.title,
        subtitle: limited ? (event.subtitle ?? 'Runtime event limit reached') : event.subtitle,
        data: event.data,
        meta: event.meta,
        groupId: event.groupId,
        logType: limited ? ('warning' as const) : event.logType,
        all: event.all,
        dropped,
        coalesced,
      })
    }

    if (newLayers) timelineLayers.value = [...timelineLayers.value, ...newLayers]
    if (!appended.length) {
      if (pendingCount) scheduleFlush()
      return
    }

    const existing = timeline.value
    const total = existing.length + appended.length
    if (total > TIMELINE_HISTORY_LIMIT) {
      const droppedEntries = total - TIMELINE_HISTORY_LIMIT + 1
      const firstDroppedLayer = existing[0]?.layerId ?? appended[0]?.layerId ?? 'timeline'
      const keepExisting = Math.max(0, existing.length - droppedEntries)
      const keepAppended = Math.min(appended.length, TIMELINE_HISTORY_LIMIT - 1)
      const next: TimelineEntry[] = []
      if (keepExisting > 0) {
        const start = existing.length - keepExisting
        for (let i = start; i < existing.length; i++) next.push(existing[i]!)
      }
      const appendedStart = appended.length - keepAppended
      for (let i = appendedStart; i < appended.length; i++) next.push(appended[i]!)
      const limitLabel = formatTimelineLimitLabel(droppedEntries, 0)
      next.push({
        id: eventSeed++,
        type: 'timeline:eventsLimited',
        time: Date.now(),
        label: limitLabel,
        layerId: firstDroppedLayer,
        title: limitLabel,
        subtitle: 'Client history limit reached',
        logType: 'warning',
        dropped: droppedEntries,
        coalesced: 0,
      })
      timeline.value = next
    } else {
      timeline.value = existing.length ? [...existing, ...appended] : appended
    }

    if (pendingCount) scheduleFlush()
  }

  function scheduleTimelineTask(task: () => void) {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => task())
    else setTimeout(task, 0)
  }

  function discardPendingTimelineEvents() {
    pendingTimelineEvents.splice(0, pendingTimelineEvents.length)
    pendingHead = 0
    pendingCount = 0
    pendingDropped = 0
    timelineQueueGeneration += 1
    timelineFlushPending = false
  }

  function formatTimelineLimitLabel(dropped: number, coalesced: number): string {
    if (dropped && coalesced) return 'Events dropped and coalesced'
    if (dropped) return 'Events dropped'
    if (coalesced) return 'Events coalesced'
    return 'Timeline events limited'
  }

  function upsertTimelineLayer(layer: TimelineLayerEntry) {
    layerIds.add(layer.id)
    const index = timelineLayers.value.findIndex((item) => item.id === layer.id)
    if (index === -1) {
      timelineLayers.value = [...timelineLayers.value, layer]
      return
    }

    const existing = timelineLayers.value[index]!
    const nextLabel = layer.label || existing.label
    const nextColor = layer.color ?? existing.color
    if (
      existing.label === nextLabel &&
      existing.color === nextColor &&
      existing.appId === (layer.appId ?? existing.appId) &&
      existing.pluginId === (layer.pluginId ?? existing.pluginId)
    )
      return

    const next = timelineLayers.value.slice()
    next[index] = {
      ...existing,
      ...layer,
      label: nextLabel,
      color: nextColor,
    }
    timelineLayers.value = next
  }

  function formatTimelineLayerLabel(layerId: string): string {
    return layerId
      .split(/[-:]/g)
      .filter(Boolean)
      .map((segment) => segment[0]?.toUpperCase() + segment.slice(1))
      .join(' ')
  }

  function clearTimelineEvents() {
    discardPendingTimelineEvents()
    timeline.value = []
    eventSeed = 0
    void getRpcClient()
      ?.command({ type: 'timeline:clear' })
      .catch(() => {})
  }

  function toggleTimelineRecording() {
    timelineRecording.value = !timelineRecording.value
    if (!timelineRecording.value) discardPendingTimelineEvents()
    void syncTimelineSettings()
  }

  async function inspectTimelineEvent(event: TimelineEntry) {
    if (!event.pluginId) return
    await getRpcClient()
      ?.command({
        type: 'timeline:inspectEvent',
        appId: event.appId,
        payload: {
          pluginId: event.pluginId,
          layerId: event.layerId,
          event: {
            time: event.time,
            title: event.title ?? event.label,
            subtitle: event.subtitle,
            data: event.data,
            meta: event.meta,
            groupId: event.groupId,
            logType: event.logType,
            all: event.all,
          },
        },
      })
      .catch(() => {})
  }

  function toggleTimelineLayerEnabled(layerId: string) {
    const disabled = new Set(disabledTimelineLayerIds.value)
    if (disabled.has(layerId)) disabled.delete(layerId)
    else disabled.add(layerId)
    disabledTimelineLayerIds.value = disabled
    void syncTimelineSettings()
  }

  function isTimelineLayerEnabled(layerId: string): boolean {
    return !disabledTimelineLayerIds.value.has(layerId)
  }

  function selectTimelineLayer(layerId: string) {
    selectedTimelineLayerId.value = layerId
  }

  async function syncTimelineSettings(client = getRpcClient()) {
    await client
      ?.command({
        type: 'timeline:setRecording',
        payload: {
          recording: timelineRecording.value,
          disabledLayerIds: [...disabledTimelineLayerIds.value],
        },
      })
      .catch(() => {})
  }

  function setTimelinePageOpen(open: boolean) {
    timelinePageOpen = open
    void syncTimelinePage()
  }

  // The runtime only records component performance while the Timeline page is open. Always
  // send the full current state, so resending after a reconnect or frame switch is safe.
  async function syncTimelinePage(client = getRpcClient()) {
    cancelTimelinePageSync()
    const revision = timelinePageRevision
    if (!client) return
    const delivered = await client
      .command({
        type: 'timeline:setPageOpen',
        payload: { clientId, revision, open: timelinePageOpen },
      })
      .then(
        (result) => result.status === 1,
        () => false,
      )
    // A missed "open" leaves the Performance layer empty, a missed "closed" keeps the page
    // paying for it. A newer sync or a disconnect replaces this one.
    if (delivered || revision !== timelinePageRevision) return
    timelinePageRetryTimer = setTimeout(() => void syncTimelinePage(), TIMELINE_PAGE_RETRY_INTERVAL)
  }

  // Retrying after a disconnect would open a new connection. The next refresh syncs again.
  function cancelTimelinePageSync() {
    timelinePageRevision++
    clearTimeout(timelinePageRetryTimer)
  }

  function formatTime(time?: number): string {
    if (!time) return '-'
    return timeFormatter.format(time)
  }

  function readTimelineSettings(): StoredTimelineSettings {
    const fallback: StoredTimelineSettings = {
      recording: true,
      disabledLayerIds: [],
      selectedLayerId: '',
    }

    if (typeof window === 'undefined') return fallback

    try {
      const raw = window.localStorage.getItem(TIMELINE_SETTINGS_STORAGE)
      if (!raw) return fallback

      const value = JSON.parse(raw) as unknown
      if (!value || typeof value !== 'object') return fallback

      const record = value as Partial<StoredTimelineSettings>
      return {
        recording: typeof record.recording === 'boolean' ? record.recording : fallback.recording,
        disabledLayerIds: Array.isArray(record.disabledLayerIds)
          ? record.disabledLayerIds.filter(
              (layerId): layerId is string => typeof layerId === 'string',
            )
          : fallback.disabledLayerIds,
        selectedLayerId:
          typeof record.selectedLayerId === 'string'
            ? record.selectedLayerId
            : fallback.selectedLayerId,
      }
    } catch {
      return fallback
    }
  }

  function writeTimelineSettings(settings: StoredTimelineSettings) {
    if (typeof window === 'undefined') return

    try {
      window.localStorage.setItem(TIMELINE_SETTINGS_STORAGE, JSON.stringify(settings))
    } catch {}
  }

  return {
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
  }
}
