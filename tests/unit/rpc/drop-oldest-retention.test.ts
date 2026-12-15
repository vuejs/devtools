import { queryObjects } from 'node:v8'
import { expect, it, vi } from 'vitest'
import { createRuntimeEventBuffer } from '../../../packages/kit/src/rpc/event-buffer'
import { resolveRuntimeBudget } from '../../../packages/kit/src/runtime/budget'
import { createRuntimePerformanceMonitor } from '../../../packages/kit/src/runtime/performance'

it('retains only live payloads when dropping the oldest unkeyed events', async () => {
  class Payload {
    kind = 'number' as const
    constructor(public value: number) {}
  }
  const performance = createRuntimePerformanceMonitor(true)
  const times: number[] = []
  const buffer = createRuntimeEventBuffer({
    budget: resolveRuntimeBudget({ timeline: { maxBufferedEvents: 2 } }),
    performance,
    setBackpressurePaused: vi.fn(),
    async emit(batch) {
      for (const event of JSON.parse(batch)) times.push(event.time)
    },
  })
  for (let i = 0; i < 100; i++)
    buffer.enqueue({
      type: 'timeline:eventAdded',
      layerId: 'x',
      title: 'x',
      time: i,
      data: new Payload(i),
    })
  const retained = queryObjects(Payload)
  expect.soft(retained).toBe(2)
  expect(performance.snapshot().bufferedEvents).toBe(2)
  await buffer.flush()
  expect(times.slice(-2)).toEqual([98, 99])
})
