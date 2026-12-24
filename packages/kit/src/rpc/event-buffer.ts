import type { RuntimeBudget, RuntimeDomainEvent, RuntimePerformanceMonitor } from '../runtime'
import { yieldToMain } from '../runtime/yield'
import { toDevtoolsRpcEvent, type DevtoolsRpcEvent } from './types'

interface SerializedEvent {
  json: string
  bytes: number
  event: DevtoolsRpcEvent
}

interface BufferedRuntimeEvent {
  event: DevtoolsRpcEvent
}

// Events flush on a timer instead of a microtask so their serialization and posting
// run in a separate task from the Vue render that produced them.
const FLUSH_DELAY_MS = 16

export interface RuntimeEventBuffer {
  enqueue(event: RuntimeDomainEvent): void
  flush(): Promise<void>
  clear(): void
}

export interface CreateRuntimeEventBufferOptions {
  budget: RuntimeBudget
  /** Sends one JSON array of events. Each call stays within `maxMessageBytes`. */
  emit(batch: string): Promise<void>
  performance: RuntimePerformanceMonitor
  setBackpressurePaused(paused: boolean): void
  now?: () => number
}

export function createRuntimeEventBuffer(
  options: CreateRuntimeEventBufferOptions,
): RuntimeEventBuffer {
  const entries = new Set<BufferedRuntimeEvent>()
  const keyedEntries = new Map<string, BufferedRuntimeEvent>()
  // Keyed events coalesce, so only events without a key can grow the buffer without bound.
  const unkeyedEntries: BufferedRuntimeEvent[] = []
  const timelineEventTimes: number[] = []
  let timelineEventTimesHead = 0
  let generation = 0
  let running: Promise<void> | undefined
  let timelineLimits = new Map<string, { dropped: number; coalesced: number }>()
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let backpressurePaused = false

  function enqueue(runtimeEvent: RuntimeDomainEvent): void {
    const event = toDevtoolsRpcEvent(runtimeEvent)
    if (!event) return
    if (event.type === 'timeline:eventAdded' && !allowTimelineEvent()) {
      options.performance.recordDropped()
      recordTimelineLimit(event, 'dropped')
      scheduleFlush()
      return
    }

    const key = getCoalescingKey(event)
    const existing = key ? keyedEntries.get(key) : undefined
    if (existing) {
      existing.event = mergeRuntimeEvents(existing.event, event)
      options.performance.recordCoalesced()
      scheduleFlush()
      return
    }

    if (!key && unkeyedEntries.length >= options.budget.timeline.maxBufferedEvents) {
      if (options.budget.transport.backpressure === 'drop-newest') {
        options.performance.recordDropped()
        if (event.type === 'timeline:eventAdded') recordTimelineLimit(event, 'dropped')
        return
      }

      if (options.budget.transport.backpressure === 'pause-collection') {
        setBackpressurePaused(true)
        options.performance.recordDropped()
        if (event.type === 'timeline:eventAdded') recordTimelineLimit(event, 'dropped')
        return
      }

      dropOldest()
    }

    // Tree patches merge in place, so the entry must own its array, not the runtime's.
    if (event.patches) event.patches = [...event.patches]
    const entry: BufferedRuntimeEvent = { event }
    entries.add(entry)
    if (key) keyedEntries.set(key, entry)
    else unkeyedEntries.push(entry)
    updateMetrics()
    scheduleFlush()
  }

  function flush(): Promise<void> {
    const current = generation
    // A new burst must never overtake an earlier, partially serialized tree.
    if (running) {
      const next = () => (current === generation ? flush() : undefined)
      return running.then(next, next)
    }
    // Publish the promise before flushBatch can synchronously call emit or clear.
    let resolveBatch!: (result: Promise<void>) => void
    const batch = new Promise<void>((resolve) => {
      resolveBatch = resolve
    }).finally(() => {
      if (running === batch) running = undefined
    })
    running = batch
    resolveBatch(flushBatch(current))
    return batch
  }

  async function flushBatch(current: number): Promise<void> {
    if (flushTimer) clearTimeout(flushTimer)
    flushTimer = undefined
    if (!entries.size && !timelineLimits.size) {
      setBackpressurePaused(false)
      return
    }

    const countsByLayer = timelineLimits
    timelineLimits = new Map()
    const events: DevtoolsRpcEvent[] = []
    for (const entry of entries) events.push(entry.event)
    entries.clear()
    unkeyedEntries.length = 0
    keyedEntries.clear()
    updateMetrics()
    setBackpressurePaused(false)

    const slice = { started: performance.now(), count: 0 }
    const work = serializeBatch(events, countsByLayer, slice)
    let step = work.next()
    while (!step.done) {
      await yieldToMain()
      if (current !== generation) return
      slice.started = performance.now()
      step = work.next()
    }
    const batches = packBatches(step.value)
    const sends: Promise<void>[] = []
    for (const batch of batches) {
      if (current !== generation) break
      sends.push(options.emit(`[${batch.parts.join(',')}]`))
    }
    const results = await Promise.allSettled(sends)
    if (current !== generation) return
    let emitted = 0
    for (let index = 0; index < results.length; index++) {
      const batch = batches[index]!
      if (results[index]!.status === 'fulfilled') {
        emitted += batch.events.length
        continue
      }
      options.performance.recordDropped(batch.events.length)
      for (const event of batch.events)
        if (event.type === 'timeline:eventAdded') recordTimelineLimit(event, 'dropped')
    }
    if (emitted) options.performance.recordEmitted(emitted)

    if (entries.size || timelineLimits.size) scheduleFlush()
  }

  function* serializeBatch(
    events: DevtoolsRpcEvent[],
    countsByLayer: typeof timelineLimits,
    slice: SerializationSlice,
  ): Generator<void, SerializedEvent[]> {
    // Serializing can drop oversized Timeline events, so report limits afterwards.
    const serialized = yield* serializeEvents(events, countsByLayer, slice)
    if (!countsByLayer.size) return serialized
    const limits: DevtoolsRpcEvent[] = []
    for (const [layerId, counts] of countsByLayer) {
      limits.push({
        type: 'timeline:eventsLimited',
        time: Date.now(),
        layerId,
        dropped: counts.dropped,
        coalesced: counts.coalesced,
      })
    }
    const reports = yield* serializeEvents(limits, countsByLayer, slice)
    return [...reports, ...serialized]
  }

  // Serializes every event once. A tree event that does not fit in one message is
  // split between its patches, which still apply in order.
  function* serializeEvents(
    events: DevtoolsRpcEvent[],
    countsByLayer: typeof timelineLimits,
    slice: SerializationSlice,
  ): Generator<void, SerializedEvent[]> {
    const serialized: SerializedEvent[] = []
    // Two bytes are left for the brackets of the batch array.
    const maxBytes = options.budget.transport.maxMessageBytes - 2
    for (const event of events) {
      if (shouldYield(slice)) yield
      if (event.type === 'components:treePatched' && event.patches?.length) {
        const chunks = yield* serializeTreeEvent(event, maxBytes, slice)
        for (const chunk of chunks) {
          if (chunk.json === undefined) options.performance.recordDropped()
          else serialized.push({ json: chunk.json, bytes: chunk.bytes, event })
        }
        continue
      }

      const json = stringify(event)
      const bytes = json === undefined ? Number.POSITIVE_INFINITY : measureUtf8Bytes(json)
      if (json === undefined || bytes > maxBytes) {
        options.performance.recordDropped()
        if (event.type === 'timeline:eventAdded')
          recordTimelineLimit(event, 'dropped', countsByLayer)
        continue
      }
      serialized.push({ json, bytes, event })
    }
    return serialized
  }

  function packBatches(serialized: SerializedEvent[]) {
    const maxBytes = options.budget.transport.maxMessageBytes
    const batches: Array<{ parts: string[]; events: DevtoolsRpcEvent[]; bytes: number }> = []
    let current: (typeof batches)[number] | undefined
    for (const { json, bytes, event } of serialized) {
      // Two bytes for the array brackets, one per separating comma.
      if (!current || current.bytes + bytes + 1 > maxBytes) {
        current = { parts: [], events: [], bytes: 2 }
        batches.push(current)
      } else current.bytes += 1
      current.parts.push(json)
      current.events.push(event)
      current.bytes += bytes
    }
    return batches
  }

  function clear(): void {
    generation++
    running = undefined
    if (flushTimer) clearTimeout(flushTimer)
    flushTimer = undefined
    entries.clear()
    unkeyedEntries.length = 0
    keyedEntries.clear()
    timelineEventTimes.length = 0
    timelineEventTimesHead = 0
    timelineLimits.clear()
    setBackpressurePaused(false)
    updateMetrics()
  }

  function allowTimelineEvent(): boolean {
    if (!options.budget.timeline.enabled) return false

    const now = options.now?.() ?? Date.now()
    const cutoff = now - 1_000
    while (
      timelineEventTimesHead < timelineEventTimes.length &&
      timelineEventTimes[timelineEventTimesHead]! <= cutoff
    )
      timelineEventTimesHead++
    if (timelineEventTimesHead > 0 && timelineEventTimesHead * 2 >= timelineEventTimes.length) {
      timelineEventTimes.copyWithin(0, timelineEventTimesHead)
      timelineEventTimes.length -= timelineEventTimesHead
      timelineEventTimesHead = 0
    }
    if (
      timelineEventTimes.length - timelineEventTimesHead >=
      options.budget.timeline.maxEventsPerSecond
    )
      return false

    timelineEventTimes.push(now)
    return true
  }

  function dropOldest(): void {
    const dropped = unkeyedEntries.shift()
    if (!dropped) return
    entries.delete(dropped)
    options.performance.recordDropped()
    if (dropped.event.type === 'timeline:eventAdded') recordTimelineLimit(dropped.event, 'dropped')
  }

  function recordTimelineLimit(
    event: DevtoolsRpcEvent,
    kind: 'dropped' | 'coalesced',
    limits = timelineLimits,
  ): void {
    if (!event.layerId) return
    const current = limits.get(event.layerId) ?? { dropped: 0, coalesced: 0 }
    current[kind] += 1
    limits.set(event.layerId, current)
  }

  function scheduleFlush(): void {
    if (flushTimer) return
    flushTimer = setTimeout(() => void flush(), FLUSH_DELAY_MS)
  }

  function setBackpressurePaused(paused: boolean): void {
    if (backpressurePaused === paused) return
    backpressurePaused = paused
    options.setBackpressurePaused(paused)
  }

  function updateMetrics(): void {
    // Sizes are only known when a flush serializes the batch.
    options.performance.setBuffer(entries.size, 0)
  }

  return { clear, enqueue, flush }
}

interface SerializationSlice {
  started: number
  count: number
}

// Sample the clock periodically, including inside a single coalesced tree event.
function shouldYield(slice: SerializationSlice): boolean {
  return ++slice.count % 64 === 0 && performance.now() - slice.started >= 4
}

function* serializeTreeEvent(
  event: DevtoolsRpcEvent,
  maxBytes: number,
  slice: SerializationSlice,
): Generator<void, Array<{ json?: string; bytes: number }>> {
  const { patches, ...envelope } = event
  const head = `${stringify(envelope)!.slice(0, -1)},"patches":[`
  const tail = ']}'
  const shellBytes = measureUtf8Bytes(head) + tail.length
  const chunks: Array<{ json?: string; bytes: number }> = []
  let parts: string[] = []
  let bytes = shellBytes

  const close = () => {
    if (!parts.length) return
    chunks.push({ json: head + parts.join(',') + tail, bytes })
    parts = []
    bytes = shellBytes
  }

  for (const patch of patches!) {
    if (shouldYield(slice)) yield
    const json = stringify(patch)
    const patchBytes = json === undefined ? Number.POSITIVE_INFINITY : measureUtf8Bytes(json)
    if (shellBytes + patchBytes > maxBytes) {
      chunks.push({ bytes: patchBytes })
      continue
    }
    const separator = parts.length ? 1 : 0
    if (bytes + separator + patchBytes > maxBytes) close()
    if (parts.length) bytes += 1
    parts.push(json!)
    bytes += patchBytes
  }
  close()
  return chunks
}

function stringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

function getCoalescingKey(event: DevtoolsRpcEvent): string | undefined {
  switch (event.type) {
    case 'components:treePatched':
      return `tree:${event.appId}`
    case 'components:stateInvalidated':
      return `state:${event.appId}:${event.componentId}`
    case 'components:treeInvalidated':
      return `tree-invalidated:${event.appId}`
    case 'inspectors:treeInvalidated':
      return `inspector-tree:${event.appId ?? 'all'}:${event.inspectorId}`
    case 'inspectors:stateInvalidated':
      return `inspector-state:${event.appId ?? 'all'}:${event.inspectorId}:${event.nodeId ?? ''}`
  }
}

function mergeRuntimeEvents(previous: DevtoolsRpcEvent, next: DevtoolsRpcEvent): DevtoolsRpcEvent {
  if (previous.type !== 'components:treePatched' || next.type !== 'components:treePatched')
    return next

  // Structural operations depend on earlier patches: an update cannot replace
  // its insert, and a reinsert must still remove the previous subtree first.
  // Appending in place keeps a burst of N tree events linear.
  // Adjacent updates of one node merge into one: a burst of adds or removes under a
  // parent otherwise sends one childCount update per child.
  const patches = (previous.patches ??= [])
  for (const patch of next.patches ?? []) {
    const last = patches.at(-1)
    if (patch.op === 'update' && last?.op === 'update' && last.id === patch.id)
      patches[patches.length - 1] = {
        op: 'update',
        id: patch.id,
        changes: { ...last.changes, ...patch.changes },
      }
    else patches.push(patch)
  }
  return { ...next, patches }
}

const budgetedMessages = new WeakMap<object, number>()

export function markRuntimeMessageWithinBudget<T extends object>(value: T, maxBytes: number): T {
  if (Number.isFinite(maxBytes)) budgetedMessages.set(value, maxBytes)
  return value
}

export function isRuntimeMessageWithinBudget(value: unknown, maxBytes: number): boolean {
  if (value == null || typeof value !== 'object') return false
  const verifiedLimit = budgetedMessages.get(value)
  return verifiedLimit !== undefined && verifiedLimit <= maxBytes
}

export function measureRuntimeMessageBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) return 0
    return typeof TextEncoder === 'undefined' ? serialized.length * 2 : measureUtf8Bytes(serialized)
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

const NON_ASCII = /[\u0080-\uffff]/

// Same length as `TextEncoder#encode`, without allocating the encoded copy.
// Lone surrogates count as U+FFFD (3 bytes), as the encoder writes them.
function measureUtf8Bytes(text: string): number {
  const firstNonAscii = text.search(NON_ASCII)
  if (firstNonAscii < 0) return text.length
  let bytes = text.length
  for (let index = firstNonAscii; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code < 0x80) continue
    if (code < 0x800) {
      bytes += 1
      continue
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        // A surrogate pair is 2 UTF-16 units and 4 UTF-8 bytes.
        bytes += 2
        index++
        continue
      }
    }
    bytes += 2
  }
  return bytes
}
