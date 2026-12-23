import { afterEach, expect, it, vi } from 'vitest'
import { createRuntimeScheduler } from '../../../packages/kit/src/runtime/scheduler'

afterEach(() => vi.useRealTimers())

it('yields between batches while flush waits for all tasks', async () => {
  vi.useFakeTimers()
  const scheduler = createRuntimeScheduler()
  const calls: number[] = []
  vi.spyOn(performance, 'now').mockImplementation(() => calls.length)
  for (let i = 0; i < 250; i++)
    scheduler.schedule(
      String(i),
      () => {
        calls.push(i)
      },
      120,
    )
  const flushed = scheduler.flush()
  await Promise.resolve()
  expect(calls).toHaveLength(4)
  await vi.runAllTimersAsync()
  await flushed
  expect(calls).toEqual(Array.from({ length: 250 }, (_, i) => i))
})

it('cancels the remainder of a yielded batch and permits fresh work', async () => {
  vi.useFakeTimers()
  const scheduler = createRuntimeScheduler()
  const stale = vi.fn()
  vi.spyOn(performance, 'now').mockImplementation(() => stale.mock.calls.length)
  for (let i = 0; i < 250; i++) scheduler.schedule(String(i), stale, 120)
  const flushed = scheduler.flush()
  await Promise.resolve()
  scheduler.clear()
  const fresh = vi.fn()
  scheduler.schedule('fresh', fresh, 120)
  await vi.runAllTimersAsync()
  await flushed
  expect(stale).toHaveBeenCalledTimes(4)
  expect(fresh).toHaveBeenCalledOnce()
})

it('does not yield solely because many inexpensive tasks were queued', async () => {
  vi.useFakeTimers()
  vi.spyOn(performance, 'now').mockReturnValue(0)
  const scheduler = createRuntimeScheduler()
  const task = vi.fn()
  for (let i = 0; i < 250; i++) scheduler.schedule(String(i), task, 120)
  await scheduler.flush()
  expect(task).toHaveBeenCalledTimes(250)
  expect(vi.getTimerCount()).toBe(0)
})

it('flushes reentrant work once and preserves coalescing', async () => {
  const scheduler = createRuntimeScheduler()
  const calls: string[] = []
  scheduler.schedule('first', () => {
    calls.push('first')
    scheduler.schedule('next', () => {
      calls.push('stale')
    })
    scheduler.schedule('next', () => {
      calls.push('latest')
    })
  })
  await scheduler.flush()
  await scheduler.flush()
  expect(calls).toEqual(['first', 'latest'])
})

it('keeps scheduling after a batch rejects while work is queued behind it', async () => {
  const scheduler = createRuntimeScheduler()
  let release!: () => void
  scheduler.schedule('failing', async () => {
    await new Promise<void>((resolve) => (release = resolve))
    throw new Error('boom')
  })
  const first = scheduler.flush()
  const queued = vi.fn()
  scheduler.schedule('queued', queued)
  const second = scheduler.flush()
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  release()
  await expect(first).rejects.toThrow('boom')
  await second
  expect(queued).toHaveBeenCalledOnce()

  const later = vi.fn()
  scheduler.schedule('later', later)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(later).toHaveBeenCalledOnce()
})

it.each([
  [1, 120],
  [120, 1],
])('respects mixed deadlines when scheduling %i ms then %i ms', async (first, second) => {
  vi.useFakeTimers()
  const scheduler = createRuntimeScheduler()
  const add = vi.fn()
  const update = vi.fn()
  for (const delay of [first, second]) {
    if (delay === 1) scheduler.schedule('add', add, 1)
    else scheduler.schedule('update', update, 120)
  }
  await vi.advanceTimersByTimeAsync(1)
  expect(add).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(118)
  expect(update).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(update).toHaveBeenCalledOnce()
})

it('runs the latest continuous update in each fixed window alongside short adds', async () => {
  vi.useFakeTimers()
  const scheduler = createRuntimeScheduler()
  const add = vi.fn()
  const update = vi.fn()
  for (let i = 0; i < 36; i++) {
    scheduler.schedule('add', add, 1)
    expect(scheduler.schedule('update', () => update(i), 120)).toBe(i % 12 !== 0)
    await vi.advanceTimersByTimeAsync(10)
    expect(update).toHaveBeenCalledTimes(Math.floor((i + 1) / 12))
  }
  expect(add).toHaveBeenCalledTimes(36)
  expect(update.mock.calls).toEqual([[11], [23], [35]])
})

it('moves a key between delay windows without running the old callback', async () => {
  vi.useFakeTimers()
  const scheduler = createRuntimeScheduler()
  const stale = vi.fn()
  const latest = vi.fn()
  scheduler.schedule('key', stale, 1)
  expect(scheduler.schedule('key', latest, 120)).toBe(true)
  await vi.advanceTimersByTimeAsync(1)
  expect(latest).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(119)
  expect(stale).not.toHaveBeenCalled()
  expect(latest).toHaveBeenCalledOnce()
})

it('flushes all deadlines immediately and clears the next mixed batch', async () => {
  vi.useFakeTimers()
  const scheduler = createRuntimeScheduler()
  const task = vi.fn()
  scheduler.schedule('add', task, 1)
  scheduler.schedule('update', task, 120)
  await scheduler.flush()
  expect(task).toHaveBeenCalledTimes(2)
  scheduler.schedule('add', task, 1)
  scheduler.schedule('update', task, 120)
  scheduler.clear()
  expect(vi.getTimerCount()).toBe(0)
  await vi.runAllTimersAsync()
  expect(task).toHaveBeenCalledTimes(2)
})
