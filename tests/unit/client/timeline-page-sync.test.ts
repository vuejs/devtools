import { effectScope, type EffectScope } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DevtoolsRpcClient } from '../../../packages/kit/src/rpc/client'
import { createDevtoolsTimeline } from '../../../packages/client/src/composables/devtools-timeline'

const command = vi.fn()
let connected: boolean
let scope: EffectScope
let timeline: ReturnType<typeof createDevtoolsTimeline>

beforeEach(() => {
  vi.useFakeTimers()
  command.mockReset().mockResolvedValue({ status: 1 })
  connected = true
  scope = effectScope()
  timeline = scope.run(() =>
    createDevtoolsTimeline(() =>
      connected ? ({ command } as unknown as DevtoolsRpcClient) : undefined,
    ),
  )!
})

afterEach(() => {
  scope.stop()
  vi.useRealTimers()
})

const reports = () => command.mock.calls.map(([request]) => request.payload)

it('retries an undelivered open report until the runtime accepts it', async () => {
  command.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ status: 0 })
  timeline.setTimelinePageOpen(true)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(reports().map((report) => report.open)).toEqual([true, true, true])
  expect(reports().map((report) => report.revision)).toEqual([1, 2, 3])
})

it('retries an undelivered closed report', async () => {
  timeline.setTimelinePageOpen(true)
  await vi.advanceTimersByTimeAsync(0)
  command.mockRejectedValueOnce(new Error('timeout'))
  timeline.setTimelinePageOpen(false)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(reports().map((report) => report.open)).toEqual([true, false, false])
})

it.each([
  ['while the report is in flight', 0],
  ['while a retry is scheduled', 500],
])('does not retry after a disconnect %s', async (_, elapsedMs) => {
  command.mockImplementationOnce(() => Promise.reject(new Error('closed')))
  timeline.setTimelinePageOpen(false)
  if (elapsedMs) await vi.advanceTimersByTimeAsync(elapsedMs)
  timeline.cancelTimelinePageSync()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(command).toHaveBeenCalledOnce()
})

it('does not retry an open report after the page closes', async () => {
  command.mockRejectedValueOnce(new Error('timeout'))
  timeline.setTimelinePageOpen(true)
  await vi.advanceTimersByTimeAsync(500)
  timeline.setTimelinePageOpen(false)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(reports().map((report) => report.open)).toEqual([true, false])
})

it('reports the current state to a runtime that connects later', async () => {
  connected = false
  timeline.setTimelinePageOpen(true)
  expect(command).not.toHaveBeenCalled()
  connected = true
  await timeline.syncTimelinePage()
  expect(reports()).toMatchObject([{ open: true, revision: 2 }])
})
