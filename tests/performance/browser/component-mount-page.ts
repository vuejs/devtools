// Runs in a real browser. Bundled by component-mount.bench.test.ts.
import { createApp, defineComponent, h, nextTick, ref, setDevtoolsHook } from 'vue'
import { installDevtoolsHook } from '../../../packages/kit/src/hook/install'
import { createMessagePortDevtoolsRpcChannel } from '../../../packages/kit/src/rpc/channel'
import { createDevtoolsRpcClient } from '../../../packages/kit/src/rpc/client'
import { createDevtoolsRpcServer } from '../../../packages/kit/src/rpc/server'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'

export type Mode = 'closed' | 'collapsed' | 'expanded'
/** `mount` adds the rows; `remove` mounts them first and measures removing all of them. */
export type Phase = 'mount' | 'remove'

export interface Sample {
  /** Vue's flush after the change, including the DevTools hooks it calls. */
  renderMs: number
  /** The longest task from the change until 300ms after the tree is ready (0 below 50ms). */
  longestTaskMs: number
  /** Time from the change until the panel has the whole tree. */
  treeReadyMs: number
  /** Whether the panel ended with the right tree. */
  correct: boolean
}

const Cell = defineComponent({
  name: 'Cell',
  props: { value: Number },
  render() {
    return h('span', String(this.value))
  },
})
const Row = defineComponent({
  name: 'Row',
  props: { index: Number },
  render() {
    return h('li', [h(Cell, { value: this.index })])
  },
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function run(
  mode: Mode,
  rows: number,
  phase: Phase = 'mount',
  maxBufferedEvents?: number,
): Promise<Sample> {
  const count = ref(0)
  const List = defineComponent({
    name: 'List',
    render: () =>
      h(
        'ul',
        Array.from({ length: count.value }, (_, index) => h(Row, { key: index, index })),
      ),
  })
  const Main = defineComponent({ name: 'Main', render: () => h('main', [h(List)]) })
  const app = createApp({ name: 'Root', render: () => h('div', [h(Main)]) })
  const el = document.createElement('div')
  document.body.append(el)

  let dispose = () => {}
  let verify = () => true
  {
    const runtime = createDevtoolsRuntime({ budget: { timeline: { maxBufferedEvents } } })
    const installed = installDevtoolsHook({ runtime, target: {} })
    setDevtoolsHook(installed.hook as never, globalThis)
    if (mode === 'closed') {
      runtime.setCollectionActive(false, 0)
      app.mount(el)
      dispose = () => {
        installed.dispose()
        runtime.dispose()
      }
    } else {
      const server = createDevtoolsRpcServer(runtime)
      const { port1, port2 } = new MessageChannel()
      const handle = server.attach(createMessagePortDevtoolsRpcChannel(port1))
      const client = createDevtoolsRpcClient({
        channel: createMessagePortDevtoolsRpcChannel(port2),
      })
      app.mount(el)
      await nextTick()
      // Root and Main are expanded by the initial snapshot; List is visible but collapsed.
      const snapshot = await client.query({ type: 'components:treeSnapshot', appId: 'app:0' })
      const list = snapshot.nodes.find((node) => node.name === 'List')
      if (!list) throw new Error('List is not in the initial tree')
      if (mode === 'expanded') runtime.components.expand('app:0', list.id)
      const rowIds = new Set<string>()
      let listChildCount = list.childCount ?? 0
      client.onEvent((event) => {
        if (event.type !== 'components:treePatched') return
        for (const patch of event.patches ?? []) {
          if (patch.op === 'insert' && patch.node.name === 'Row') rowIds.add(patch.node.id)
          if (patch.op === 'remove') rowIds.delete(patch.id)
          if (patch.op === 'update' && patch.id === list.id && patch.changes.childCount != null)
            listChildCount = patch.changes.childCount
        }
      })
      verify = () =>
        listChildCount === count.value && (mode !== 'expanded' || rowIds.size === count.value)
      dispose = () => {
        client.dispose()
        handle.dispose()
        installed.dispose()
        runtime.dispose()
        port1.close()
        port2.close()
      }
    }
  }
  await sleep(50)
  const target = phase === 'mount' ? rows : 0
  if (phase === 'remove') {
    count.value = rows
    await nextTick()
    const mounted = performance.now()
    while (!verify() && performance.now() - mounted < 5_000) await sleep(2)
    await sleep(300)
  }

  let longestTaskMs = 0
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) longestTaskMs = Math.max(longestTaskMs, entry.duration)
  })
  observer.observe({ type: 'longtask', buffered: false })
  const started = performance.now()
  count.value = target
  await nextTick()
  // nextTick resolves right after Vue's flush, in the same task. Work deferred out of
  // the render shows up in longestTaskMs and treeReadyMs instead.
  const renderMs = performance.now() - started
  while (!verify() && performance.now() - started < 5_000) await sleep(2)
  const treeReadyMs = performance.now() - started
  await sleep(300)
  observer.disconnect()

  const correct = verify()
  app.unmount()
  dispose()
  setDevtoolsHook(undefined!, {})
  el.remove()
  return { renderMs, longestTaskMs, treeReadyMs, correct }
}

;(globalThis as { runMountBench?: typeof run }).runMountBench = run
