import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveRuntimeBudget } from '../../../packages/kit/src/runtime/budget'
import { createRuntimePerformanceMonitor } from '../../../packages/kit/src/runtime/performance'
import {
  createRuntimeEventBuffer,
  measureRuntimeMessageBytes,
} from '../../../packages/kit/src/rpc/event-buffer'
import type { DevtoolsRpcEvent } from '../../../packages/kit/src/rpc/types'
import type { RuntimeDomainEvent } from '../../../packages/kit/src/runtime'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../../fixtures'
import type { ComponentTreeNodeSnapshot } from '../../../packages/kit/src/protocol'
import { applyComponentTreePatches } from '../../../packages/client/src/utils/component-tree-patches'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// Unpacks each emitted batch so assertions can read individual events.
function eventsOf(handler: (event: DevtoolsRpcEvent) => void) {
  return async (batch: string) => {
    for (const event of JSON.parse(batch) as DevtoolsRpcEvent[]) handler(event)
  }
}

function treeInsert(index: number, time = index): RuntimeDomainEvent {
  return {
    type: 'components:treePatched',
    appId: 'app:0',
    time,
    version: time,
    patches: [
      {
        op: 'insert',
        node: { id: `n:${index}`, appId: 'app:0', parentId: 'root', name: 'Node', updatedAt: 1 },
      },
    ],
  }
}

describe('runtime RPC event buffer', () => {
  it('can flush again after emit synchronously clears the buffer', async () => {
    const sent: number[] = []
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget({ transport: { maxMessageBytes: 1024 } }),
      emit: eventsOf((event) => {
        sent.push(event.time)
        if (event.time === 1) buffer.clear()
      }),
      performance: createRuntimePerformanceMonitor(true),
      setBackpressurePaused: vi.fn(),
    })
    // The first send clears the buffer before the second packet is posted.
    for (const time of [1, 99])
      buffer.enqueue({ type: 'apps:changed', appId: 'a'.repeat(600), time })
    await buffer.flush()
    buffer.enqueue(treeInsert(2))
    const next = buffer.flush()
    try {
      await Promise.resolve()
      expect(sent).toEqual([1, 2])
    } finally {
      // Break a stuck chain of flush continuations even on regression.
      buffer.clear()
    }
    await next
  })

  it('does not let a queued flush drain a new connection before its timer', async () => {
    vi.useFakeTimers()
    let resume!: () => void
    const pause = new Promise<void>((resolve) => {
      resume = resolve
    })
    const emit = vi.fn(async () => {}).mockImplementationOnce(() => pause)
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget(),
      emit,
      performance: createRuntimePerformanceMonitor(true),
      setBackpressurePaused: vi.fn(),
    })
    buffer.enqueue(treeInsert(1))
    const first = buffer.flush()
    buffer.enqueue(treeInsert(2))
    const queued = buffer.flush()
    buffer.clear()
    buffer.enqueue(treeInsert(3))
    resume()
    await Promise.all([first, queued])
    expect(emit).toHaveBeenCalledOnce()
    await vi.runAllTimersAsync()
    expect(emit).toHaveBeenCalledTimes(2)
    expect(emit).toHaveBeenLastCalledWith(expect.stringContaining('n:3'))
  })

  it.each([false, true])('yields inside a tree burst and handles clear=%s', async (clear) => {
    let clock = 0
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 5))
    let resume!: () => void
    const pause = new Promise<void>((resolve) => {
      resume = resolve
    })
    const yieldTask = vi.fn(() => pause)
    vi.stubGlobal('scheduler', { yield: yieldTask })
    const wire: DevtoolsRpcEvent[] = []
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget(),
      emit: eventsOf((event) => wire.push(event)),
      performance: createRuntimePerformanceMonitor(true),
      setBackpressurePaused: vi.fn(),
    })
    for (let i = 0; i < 150; i++) buffer.enqueue(treeInsert(i))
    const first = buffer.flush()
    expect(yieldTask).toHaveBeenCalledOnce()
    expect(wire).toHaveLength(0)
    if (clear) buffer.clear()
    buffer.enqueue({ type: 'apps:changed', appId: 'app:1', time: 151 })
    const second = buffer.flush()
    resume()
    await Promise.all([first, second])
    expect(wire.at(-1)?.type).toBe('apps:changed')
    expect(wire).toHaveLength(clear ? 1 : 2)
    if (!clear) expect(wire[0]?.patches).toHaveLength(150)
  })

  it('flushes after the producing task, as one message', async () => {
    vi.useFakeTimers()
    const emit = vi.fn(async (_batch: string) => {})
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget(),
      emit,
      performance: createRuntimePerformanceMonitor(true),
      setBackpressurePaused: vi.fn(),
    })
    for (let index = 0; index < 100; index++) {
      buffer.enqueue(treeInsert(index))
      buffer.enqueue({ type: 'apps:changed', appId: `app:${index}`, time: index })
    }
    await Promise.resolve()
    expect(emit).not.toHaveBeenCalled()

    await vi.runAllTimersAsync()
    expect(emit).toHaveBeenCalledOnce()
    const events = JSON.parse(emit.mock.calls[0]![0]) as DevtoolsRpcEvent[]
    expect(events).toHaveLength(101)
    expect(events[0]!.patches).toHaveLength(100)
  })

  it('serializes queued tree nodes when the batch flushes', async () => {
    const runtime = createDevtoolsRuntime()
    const fixture = createComponentTreeFixture(22)
    const root = fixture.instances[0]!
    root.subTree.children = []
    const wire: DevtoolsRpcEvent[] = []
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget(),
      emit: eventsOf((event) => wire.push(event)),
      performance: createRuntimePerformanceMonitor(true),
      setBackpressurePaused: vi.fn(),
    })
    runtime.dispatch({
      type: 'app:init',
      app: fixture.app,
      version: '3.5.0',
      vueTypes: {},
      time: 1,
    })
    await runtime.query({ type: 'components:treeSnapshot', appId: 'app:0' })
    const stop = runtime.subscribe('components:treePatched', (event) => buffer.enqueue(event))
    const branch = fixture.instances[1]!
    branch.subTree.children = []
    root.subTree.children.push({ component: branch })
    runtime.dispatch({
      type: 'component:add',
      appId: 'app:0',
      instance: branch,
      parent: root,
      time: 2,
    })
    // Record branch first, so its queued insert sees childCount change afterwards.
    await runtime.scheduler.flush()
    for (const instance of fixture.instances.slice(2)) {
      instance.parent = branch
      branch.subTree.children.push({ component: instance })
      runtime.dispatch({ type: 'component:add', appId: 'app:0', instance, parent: branch, time: 3 })
    }
    await buffer.flush()
    const inserted = wire[0]!.patches!.find((patch) => patch.op === 'insert')
    expect(inserted).toMatchObject({ node: { childCount: 20 } })
    stop()
    runtime.dispose()
  })

  it('does not mutate the patch arrays the runtime dispatched', async () => {
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget(),
      emit: async () => {},
      performance: createRuntimePerformanceMonitor(true),
      setBackpressurePaused: vi.fn(),
    })
    const first = treeInsert(1)
    buffer.enqueue(first)
    buffer.enqueue(treeInsert(2))
    await buffer.flush()
    expect((first as { patches: unknown[] }).patches).toHaveLength(1)
  })

  it('merges adjacent updates of one node and keeps the rest in order', async () => {
    const wire: DevtoolsRpcEvent[] = []
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget(),
      emit: eventsOf((event) => wire.push(event)),
      performance: createRuntimePerformanceMonitor(true),
      setBackpressurePaused: vi.fn(),
    })
    const update = (id: string, changes: object, time: number): RuntimeDomainEvent => ({
      type: 'components:treePatched',
      appId: 'app:0',
      time,
      version: time,
      patches: [{ op: 'update', id, changes }],
    })
    const first = update('list', { childCount: 3 }, 1)
    buffer.enqueue(first)
    buffer.enqueue(update('list', { childCount: 2 }, 2))
    buffer.enqueue(update('list', { name: 'Renamed' }, 3))
    buffer.enqueue(update('other', { childCount: 1 }, 4))
    buffer.enqueue(update('list', { childCount: 1 }, 5))
    await buffer.flush()

    expect(wire[0]!.patches).toEqual([
      { op: 'update', id: 'list', changes: { childCount: 2, name: 'Renamed' } },
      { op: 'update', id: 'other', changes: { childCount: 1 } },
      { op: 'update', id: 'list', changes: { childCount: 1 } },
    ])
    expect((first as { patches: unknown[] }).patches).toEqual([
      { op: 'update', id: 'list', changes: { childCount: 3 } },
    ])
  })

  it('keeps component change notices inside the page', async () => {
    const emit = vi.fn(async (_batch: string) => {})
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget(),
      emit,
      performance: createRuntimePerformanceMonitor(true),
      setBackpressurePaused: vi.fn(),
    })
    buffer.enqueue({
      type: 'components:changed',
      appId: 'app:0',
      componentId: 'app:0:1',
      reason: 'update',
      time: 1,
    })
    await buffer.flush()
    expect(emit).not.toHaveBeenCalled()
  })

  it('splits a tree batch over maxMessageBytes between patches, in order', async () => {
    const maxMessageBytes = 2_048
    const batches: string[] = []
    let nodes: ComponentTreeNodeSnapshot[] = [
      { id: 'root', appId: 'app:0', name: 'Root', updatedAt: 1 },
    ]
    const performance = createRuntimePerformanceMonitor(true)
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget({ transport: { maxMessageBytes } }),
      async emit(batch) {
        batches.push(batch)
        for (const event of JSON.parse(batch) as DevtoolsRpcEvent[])
          nodes = applyComponentTreePatches(nodes, event.patches ?? [])
      },
      performance,
      setBackpressurePaused: vi.fn(),
    })
    for (let index = 0; index < 200; index++) buffer.enqueue(treeInsert(index))
    buffer.enqueue({
      type: 'components:treePatched',
      appId: 'app:0',
      time: 201,
      version: 201,
      patches: [{ op: 'update', id: 'n:0', changes: { name: 'Updated ü🌲' } }],
    })
    await buffer.flush()

    expect(batches.length).toBeGreaterThan(1)
    const encoder = new TextEncoder()
    for (const batch of batches)
      expect(encoder.encode(batch).byteLength).toBeLessThanOrEqual(maxMessageBytes)
    expect(nodes.map((node) => node.id)).toEqual([
      'root',
      ...Array.from({ length: 200 }, (_, index) => `n:${index}`),
    ])
    expect(nodes[1]!.name).toBe('Updated ü🌲')
    expect(performance.snapshot().droppedEvents).toBe(0)
  })

  it('keeps tree patches when a burst queues more keyed events than maxBufferedEvents', async () => {
    const wire: DevtoolsRpcEvent[] = []
    const performance = createRuntimePerformanceMonitor(true)
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget({ timeline: { maxBufferedEvents: 10 } }),
      emit: eventsOf((event) => wire.push(event)),
      performance,
      setBackpressurePaused: vi.fn(),
    })
    for (let index = 0; index < 100; index++) {
      buffer.enqueue(treeInsert(index))
      buffer.enqueue({
        type: 'components:stateInvalidated',
        appId: 'app:0',
        componentId: `n:${index}`,
        reason: 'add',
        version: 1,
        time: index,
      })
    }
    await buffer.flush()

    expect(wire.find((event) => event.type === 'components:treePatched')?.patches).toHaveLength(100)
    expect(wire.filter((event) => event.type === 'components:stateInvalidated')).toHaveLength(100)
    expect(performance.snapshot().droppedEvents).toBe(0)
  })

  it('keeps serialization work linear for a large structural burst', async () => {
    const original = JSON.stringify
    const volumes: number[] = []
    for (const count of [1000, 2000]) {
      let serializedCharacters = 0
      const stringify = vi.spyOn(JSON, 'stringify').mockImplementation((...args) => {
        const result = original(...args)
        serializedCharacters += result?.length ?? 0
        return result
      })
      const emit = vi.fn(async (_batch: string) => {})
      const buffer = createRuntimeEventBuffer({
        budget: resolveRuntimeBudget(),
        emit,
        performance: createRuntimePerformanceMonitor(true),
        setBackpressurePaused: vi.fn(),
      })
      for (let index = 0; index < count; index++) buffer.enqueue(treeInsert(index, 1))
      await buffer.flush()
      stringify.mockRestore()
      expect(emit).toHaveBeenCalledTimes(1)
      expect(JSON.parse(emit.mock.calls[0]![0])[0].patches).toHaveLength(count)
      volumes.push(serializedCharacters)
    }
    expect(volumes[1]! / volumes[0]!).toBeLessThan(2.1)
  })

  it('preserves structural patch order when combining tree updates', async () => {
    const root: ComponentTreeNodeSnapshot = {
      id: 'root',
      appId: 'app:0',
      name: 'Root',
      updatedAt: 1,
    }
    const child: ComponentTreeNodeSnapshot = {
      id: 'child',
      appId: 'app:0',
      parentId: 'root',
      name: 'Child',
      updatedAt: 1,
    }
    let nodes = [root]
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget(),
      performance: createRuntimePerformanceMonitor(true),
      setBackpressurePaused: vi.fn(),
      emit: eventsOf((event) => {
        if (event.type === 'components:treePatched')
          nodes = applyComponentTreePatches(nodes, event.patches ?? [])
      }),
    })
    buffer.enqueue({
      type: 'components:treePatched',
      appId: 'app:0',
      time: 1,
      version: 1,
      patches: [{ op: 'insert', node: child }],
    })
    buffer.enqueue({
      type: 'components:treePatched',
      appId: 'app:0',
      time: 2,
      version: 2,
      patches: [{ op: 'update', id: 'child', changes: { name: 'Updated child' } }],
    })
    await buffer.flush()
    expect(nodes.map((node) => node.name)).toEqual(['Root', 'Updated child'])
    buffer.enqueue({
      type: 'components:treePatched',
      appId: 'app:0',
      time: 3,
      version: 3,
      patches: [{ op: 'remove', id: 'root' }],
    })
    buffer.enqueue({
      type: 'components:treePatched',
      appId: 'app:0',
      time: 4,
      version: 4,
      patches: [{ op: 'insert', node: { ...root, name: 'New root' } }],
    })
    await buffer.flush()
    expect(nodes.map((node) => node.name)).toEqual(['New root'])
  })

  it('measures plugin notifications after removing cyclic application references', async () => {
    const { app } = createComponentTreeFixture(3)
    const performance = createRuntimePerformanceMonitor(true)
    const emit = vi.fn()
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget({ transport: { maxMessageBytes: 1_024 } }),
      emit: eventsOf(emit),
      performance,
      setBackpressurePaused: vi.fn(),
    })

    buffer.enqueue({ type: 'plugin:setup', time: 1, descriptor: { id: 'plugin', app }, setup() {} })
    await buffer.flush()

    expect(emit).toHaveBeenCalledExactlyOnceWith({ type: 'plugin:setup', time: 1 })
    expect(performance.snapshot().droppedEvents).toBe(0)
  })

  it('does not serialize internal Vue hook events or count them as transport drops', async () => {
    const readInstance = vi.fn(() => 'internal')
    const instance = {
      get value() {
        return readInstance()
      },
    }
    const performance = createRuntimePerformanceMonitor(true)
    const emit = vi.fn(async (_batch: string) => {})
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget(),
      emit,
      performance,
      setBackpressurePaused: vi.fn(),
    })

    buffer.enqueue({ type: 'component:update', time: 1, appId: 'app:0', instance })
    await buffer.flush()

    expect(readInstance).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
    expect(performance.snapshot().droppedEvents).toBe(0)
  })

  it.each([
    ['drop-oldest', ['app:1', 'app:2']],
    ['drop-newest', ['app:0', 'app:1']],
    ['pause-collection', ['app:0', 'app:1']],
  ] as const)('applies the %s backpressure strategy', async (strategy, expectedAppIds) => {
    const emitted: string[] = []
    const setBackpressurePaused = vi.fn()
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget({
        timeline: { maxBufferedEvents: 2 },
        transport: { backpressure: strategy },
      }),
      emit: eventsOf((event) => {
        if (event.appId) emitted.push(event.appId)
      }),
      performance: createRuntimePerformanceMonitor(true),
      setBackpressurePaused,
    })

    for (let index = 0; index < 3; index += 1)
      buffer.enqueue({ appId: `app:${index}`, time: index, type: 'apps:changed' })
    await buffer.flush()

    expect(emitted).toEqual(expectedAppIds)
    if (strategy === 'pause-collection') {
      expect(setBackpressurePaused).toHaveBeenNthCalledWith(1, true)
      expect(setBackpressurePaused).toHaveBeenLastCalledWith(false)
    }
  })

  it('coalesces keyed updates and rate-limits timeline bursts', async () => {
    const emitted: unknown[] = []
    const performance = createRuntimePerformanceMonitor(true)
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget({
        timeline: { maxBufferedEvents: 4, maxEventsPerSecond: 2 },
        transport: { maxMessageBytes: 1_024 },
      }),
      emit: eventsOf((event) => emitted.push(event)),
      performance,
      setBackpressurePaused: vi.fn(),
    })

    for (let version = 1; version <= 10; version += 1) {
      buffer.enqueue({
        appId: 'app:0',
        componentId: 'app:0:1',
        reason: 'update',
        time: version,
        type: 'components:stateInvalidated',
        version,
      })
    }
    for (let index = 0; index < 5; index += 1) {
      buffer.enqueue({
        layerId: 'stress',
        time: index,
        title: `event ${index}`,
        type: 'timeline:eventAdded',
      })
    }

    expect(performance.snapshot()).toMatchObject({
      bufferedEvents: 3,
      coalescedEvents: 9,
      droppedEvents: 3,
    })

    await buffer.flush()

    expect(emitted).toEqual([
      expect.objectContaining({
        type: 'timeline:eventsLimited',
        layerId: 'stress',
        dropped: 3,
      }),
      expect.objectContaining({ type: 'components:stateInvalidated' }),
      expect.objectContaining({ title: 'event 0', type: 'timeline:eventAdded' }),
      expect.objectContaining({ title: 'event 1', type: 'timeline:eventAdded' }),
    ])
    expect(performance.snapshot().bufferedEvents).toBe(0)
  })

  it('marks an oversized Timeline event instead of dropping it silently', async () => {
    const performance = createRuntimePerformanceMonitor(true)
    const emit = vi.fn()
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget({ transport: { maxMessageBytes: 64 } }),
      emit: eventsOf(emit),
      performance,
      setBackpressurePaused: vi.fn(),
    })

    buffer.enqueue({
      layerId: 'oversized',
      time: 1,
      title: 'x'.repeat(1_000),
      type: 'timeline:eventAdded',
    })

    await buffer.flush()
    expect(performance.snapshot()).toMatchObject({ bufferedEvents: 0, droppedEvents: 1 })
    expect(emit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: 'timeline:eventsLimited',
        layerId: 'oversized',
        dropped: 1,
      }),
    )
  })

  it('keeps buffers empty during a simulated five-minute stream', async () => {
    let now = 0
    const performance = createRuntimePerformanceMonitor(true)
    const emit = vi.fn()
    const buffer = createRuntimeEventBuffer({
      budget: resolveRuntimeBudget({
        timeline: { maxBufferedEvents: 10, maxEventsPerSecond: 5 },
      }),
      emit: eventsOf(emit),
      now: () => now,
      performance,
      setBackpressurePaused: vi.fn(),
    })

    for (let second = 0; second < 300; second += 1) {
      now = second * 1_000
      for (let event = 0; event < 5; event += 1) {
        buffer.enqueue({
          layerId: 'five-minute-stress',
          time: now + event,
          title: String(event),
          type: 'timeline:eventAdded',
        })
      }
      await buffer.flush()
    }

    expect(emit).toHaveBeenCalledTimes(1_500)
    expect(performance.snapshot()).toMatchObject({ bufferedBytes: 0, bufferedEvents: 0 })
  })
})

describe('runtime message byte measurement', () => {
  it('matches TextEncoder for every UTF-8 width and lone surrogates', () => {
    const samples = [
      '',
      'plain ascii',
      'café δέλτα',
      '中文字符',
      'tree 🌲 emoji 👩‍💻',
      'lone \ud800 high',
      'lone \udc00 low',
      'trailing high \ud83c',
      { nested: ['é', '🌲', { key: '߿ࠀ￿' }] },
    ]
    const encoder = new TextEncoder()
    for (const sample of samples)
      expect(measureRuntimeMessageBytes(sample)).toBe(
        encoder.encode(JSON.stringify(sample)).byteLength,
      )
  })
})
