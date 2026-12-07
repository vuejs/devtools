import { monitorEventLoopDelay, performance as clock } from 'node:perf_hooks'
import { MessageChannel } from 'node:worker_threads'
import { describe, it } from 'vitest'
import type { DevtoolsRpcEvent } from '../../packages/kit/src/rpc/types'
import { createMessagePortDevtoolsRpcChannel } from '../../packages/kit/src/rpc/channel'
import { createDevtoolsRpcClient } from '../../packages/kit/src/rpc/client'
import { createDevtoolsRpcServer } from '../../packages/kit/src/rpc/server'
import { createDevtoolsRuntime } from '../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../fixtures'

// Measures what a connected panel costs the page's main thread when the app mounts
// and re-renders many visible components. Runs through the real RPC server, a real
// structured-clone MessagePort and the client. Opt in with BENCH=1; BENCH_SIZES / BENCH_RUNS
// change scale.
const SIZES = (process.env.BENCH_SIZES ?? '2000,10000,20000').split(',').map(Number)
const RUNS = Number(process.env.BENCH_RUNS ?? 5)
const UPDATES_PER_COMPONENT = 3

interface Sample {
  burstTaskMs: number
  longestTaskMs: number
  deliveredMs: number
  cpuMs: number
  posts: number
  /** Share of the expected events the client received; below 1 means the panel lost data. */
  delivered: number
}

type Fixture = ReturnType<typeof createComponentTreeFixture>
type Instance = Fixture['instances'][number]

async function setup() {
  const fixture = createComponentTreeFixture(1)
  const root = fixture.instances[0]!
  // BENCH_MAX_BUFFERED raises the buffer limit so older code can be measured without drops.
  const maxBufferedEvents = Number(process.env.BENCH_MAX_BUFFERED) || undefined
  const runtime = createDevtoolsRuntime({ budget: { timeline: { maxBufferedEvents } } })
  const server = createDevtoolsRpcServer(runtime)
  const { port1, port2 } = new MessageChannel()
  let posts = 0
  const post = port1.postMessage.bind(port1)
  port1.postMessage = (message: unknown) => {
    posts++
    post(message)
  }
  const handle = server.attach(createMessagePortDevtoolsRpcChannel(port1 as unknown as MessagePort))
  const client = createDevtoolsRpcClient({
    channel: createMessagePortDevtoolsRpcChannel(port2 as unknown as MessagePort),
  })
  const received = { inserts: 0, invalidated: 0 }
  client.onEvent((event: DevtoolsRpcEvent) => {
    if (event.type === 'components:treePatched')
      for (const patch of event.patches ?? []) if (patch.op === 'insert') received.inserts++
    if (event.type === 'components:stateInvalidated') received.invalidated++
  })
  runtime.dispatch({ type: 'app:init', app: fixture.app, version: '3.5.0', vueTypes: {}, time: 1 })
  await client.query({ type: 'components:treeSnapshot', appId: 'app:0' })
  return {
    fixture,
    root,
    runtime,
    received,
    posts: () => posts,
    dispose() {
      client.dispose()
      handle.dispose()
      runtime.dispose()
      port1.close()
      port2.close()
    },
  }
}

async function measure(
  dispatch: () => void,
  delivered: () => number,
  posts: () => number,
): Promise<Sample> {
  const histogram = monitorEventLoopDelay({ resolution: 1 })
  histogram.enable()
  const postsBefore = posts()
  const cpuBefore = process.cpuUsage()
  const started = clock.now()
  dispatch()
  // setImmediate runs after the dispatching task and all of its microtasks.
  await new Promise<void>((resolve) => setImmediate(resolve))
  const burstTaskMs = clock.now() - started
  // Wait until everything arrived, or until the transport stays quiet long enough
  // that nothing else is coming (the runtime debounces updates by 120ms).
  let lastPosts = posts()
  let lastChange = clock.now()
  let lastArrival = clock.now()
  let lastShare = delivered()
  while (delivered() < 1 && clock.now() - lastChange < 500) {
    await new Promise<void>((resolve) => setTimeout(resolve, 1))
    if (posts() !== lastPosts || delivered() !== lastShare) {
      lastPosts = posts()
      lastShare = delivered()
      lastChange = clock.now()
      lastArrival = lastChange
    }
  }
  const deliveredMs = (delivered() >= 1 ? clock.now() : lastArrival) - started
  const cpu = process.cpuUsage(cpuBefore)
  histogram.disable()
  return {
    burstTaskMs,
    // The loop delay of the burst task is already burstTaskMs; report the larger.
    longestTaskMs: Math.max(burstTaskMs, histogram.max / 1e6),
    deliveredMs,
    cpuMs: (cpu.user + cpu.system) / 1000,
    posts: posts() - postsBefore,
    delivered: delivered(),
  }
}

function median(samples: Sample[]): Sample {
  const pick = (key: keyof Sample) => {
    const values = samples.map((sample) => sample[key]).sort((a, b) => a - b)
    return Math.round(values[Math.floor(values.length / 2)]! * 10) / 10
  }
  return {
    burstTaskMs: pick('burstTaskMs'),
    longestTaskMs: pick('longestTaskMs'),
    deliveredMs: pick('deliveredMs'),
    cpuMs: pick('cpuMs'),
    posts: pick('posts'),
    delivered: Math.min(...samples.map((sample) => sample.delivered)),
  }
}

function createChild(root: Instance, uid: number): Instance {
  const child: Instance = {
    uid,
    type: { name: `MountedComponent${uid}`, __file: `/fixtures/MountedComponent${uid}.vue` },
    subTree: { children: [] },
    parent: root,
  }
  root.subTree.children.push({ component: child })
  return child
}

async function runOnce(size: number) {
  const context = await setup()
  const children: Instance[] = []
  const mount = await measure(
    () => {
      for (let uid = 1; uid <= size; uid++) {
        const child = createChild(context.root, uid)
        children.push(child)
        context.runtime.dispatch({
          type: 'component:add',
          appId: 'app:0',
          app: context.fixture.app,
          instance: child,
          parent: context.root,
          time: uid,
        })
      }
    },
    () => context.received.inserts / size,
    context.posts,
  )
  const invalidatedBefore = context.received.invalidated
  const update = await measure(
    () => {
      for (let round = 0; round < UPDATES_PER_COMPONENT; round++)
        for (const child of children)
          context.runtime.dispatch({
            type: 'component:update',
            appId: 'app:0',
            app: context.fixture.app,
            instance: child,
            parent: context.root,
            time: round,
          })
    },
    () => (context.received.invalidated - invalidatedBefore) / size,
    context.posts,
  )
  context.dispose()
  return { mount, update }
}

describe.skipIf(!process.env.BENCH)('event transport while a panel is connected', () => {
  it('reports mount and update bursts', { timeout: 600_000 }, async () => {
    const rows: Array<Record<string, string | number>> = []
    await runOnce(500) // warm up
    for (const size of SIZES) {
      const mounts: Sample[] = []
      const updates: Sample[] = []
      for (let run = 0; run < RUNS; run++) {
        const { mount, update } = await runOnce(size)
        mounts.push(mount)
        updates.push(update)
      }
      rows.push({ scenario: `mount ${size}`, ...median(mounts) })
      rows.push({ scenario: `update ${size}x${UPDATES_PER_COMPONENT}`, ...median(updates) })
    }
    console.table(rows)
    if (process.env.BENCH_OUT) {
      const { writeFileSync } = await import('node:fs')
      writeFileSync(process.env.BENCH_OUT, JSON.stringify(rows, null, 2))
    }
  })
})
