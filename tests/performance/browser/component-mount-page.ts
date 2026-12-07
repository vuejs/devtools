// Runs in a real browser. Bundled by component-mount.bench.test.ts.
import { createApp, defineComponent, h, nextTick, ref, setDevtoolsHook } from 'vue'
import { installDevtoolsHook } from '../../../packages/kit/src/hook/install'
import { createMessagePortDevtoolsRpcChannel } from '../../../packages/kit/src/rpc/channel'
import { createDevtoolsRpcClient } from '../../../packages/kit/src/rpc/client'
import { createDevtoolsRpcServer } from '../../../packages/kit/src/rpc/server'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'

export type Mode = 'closed' | 'collapsed' | 'expanded'

export interface Sample {
  /** The task that runs `count.value = rows` and Vue's flush, including DevTools hooks. */
  renderMs: number
  /** The longest task in the 300ms after the change (long tasks are 50ms or more). */
  longestTaskMs: number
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

async function run(mode: Mode, rows: number): Promise<Sample> {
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
    const runtime = createDevtoolsRuntime()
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
      let rowInserts = 0
      let listChildCount = list.childCount ?? 0
      client.onEvent((event) => {
        if (event.type !== 'components:treePatched') return
        for (const patch of event.patches ?? []) {
          if (patch.op === 'insert' && patch.node.name === 'Row') rowInserts++
          if (patch.op === 'update' && patch.id === list.id && patch.changes.childCount != null)
            listChildCount = patch.changes.childCount
        }
      })
      verify = () => (mode === 'expanded' ? rowInserts === rows : listChildCount === rows)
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

  let longestTaskMs = 0
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) longestTaskMs = Math.max(longestTaskMs, entry.duration)
  })
  observer.observe({ type: 'longtask', buffered: false })
  const started = performance.now()
  count.value = rows
  await nextTick()
  // A zero-delay timeout runs after the current task, which holds Vue's whole flush.
  await sleep(0)
  const renderMs = performance.now() - started
  await sleep(300)
  observer.disconnect()

  const correct = verify()
  app.unmount()
  dispose()
  setDevtoolsHook(undefined!, {})
  el.remove()
  return { renderMs, longestTaskMs: Math.max(renderMs, longestTaskMs), correct }
}

;(globalThis as { runMountBench?: typeof run }).runMountBench = run
