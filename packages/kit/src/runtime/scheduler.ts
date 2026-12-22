import type { MaybePromise } from './types'
import { yieldToMain } from './yield'

export interface RuntimeScheduler {
  schedule(key: string, task: () => MaybePromise<void>, delayMs?: number): boolean
  flush(): Promise<void>
  clear(): void
}

interface Lane {
  delay: number
  keys: Set<string>
  timer?: ReturnType<typeof setTimeout>
}

export function createRuntimeScheduler(): RuntimeScheduler {
  // Keep global insertion order for flush(), but give each delay its own fixed window.
  const tasks = new Map<string, { task: () => MaybePromise<void>; lane: Lane }>()
  const lanes = new Map<number, Lane>()
  let running: Promise<void> | undefined
  let generation = 0

  function openLane(delay: number): Lane {
    const lane: Lane = { delay, keys: new Set() }
    lanes.set(delay, lane)
    const drain = () => void run(lane)
    if (delay > 0) lane.timer = setTimeout(drain, delay)
    else queueMicrotask(drain)
    return lane
  }

  function closeLane(lane: Lane) {
    if (lane.timer !== undefined) clearTimeout(lane.timer)
    lanes.delete(lane.delay)
  }

  function run(lane?: Lane): Promise<void> {
    // A queued microtask or a waiting drain may outlive its window.
    if (lane && lanes.get(lane.delay) !== lane) return Promise.resolve()
    if (running) {
      // Drain queued work even when the in-flight batch rejects; its caller sees that error.
      const next = () => (tasks.size ? run(lane) : undefined)
      return running.then(next, next)
    }
    const batch: (() => MaybePromise<void>)[] = []
    for (const key of lane ? lane.keys : tasks.keys()) {
      batch.push(tasks.get(key)!.task)
      tasks.delete(key)
    }
    if (lane) closeLane(lane)
    else for (const pending of lanes.values()) closeLane(pending)
    const batchGeneration = generation
    running = Promise.resolve()
      .then(async () => {
        const results: Promise<{ error: unknown } | undefined>[] = []
        let started = performance.now()
        for (const task of batch) {
          if (batchGeneration !== generation) break
          // Attach rejection handlers immediately while other work is yielded.
          try {
            results.push(
              Promise.resolve(task()).then(
                () => undefined,
                (error) => ({ error }),
              ),
            )
          } catch (error) {
            results.push(Promise.resolve({ error }))
          }
          if (performance.now() - started >= 4) {
            await yieldToMain()
            started = performance.now()
          }
        }
        const settled = await Promise.all(results)
        const failure = settled.find((result) => result !== undefined)
        if (failure) throw failure.error
      })
      .finally(() => {
        running = undefined
      })
    return running
  }

  return {
    schedule(key, task, delayMs = 0) {
      const previous = tasks.get(key)?.lane
      const delay = delayMs > 0 ? delayMs : 0
      const lane = lanes.get(delay) ?? openLane(delay)
      if (previous && previous !== lane) {
        previous.keys.delete(key)
        if (!previous.keys.size) closeLane(previous)
      }
      lane.keys.add(key)
      tasks.set(key, { task, lane })
      return !!previous
    },
    flush: () => run(),
    clear() {
      generation++
      for (const lane of lanes.values()) closeLane(lane)
      tasks.clear()
    },
  }
}
