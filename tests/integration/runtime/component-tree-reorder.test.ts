// @vitest-environment happy-dom

import type { App } from 'vue'
import type { ComponentTreeNodeSnapshot } from '../../../packages/kit/src/protocol'
import type { InstalledDevtoolsHook } from '../../../packages/kit/src/hook/install'
import type { DevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import {
  createApp,
  defineComponent,
  h,
  KeepAlive,
  nextTick,
  ref,
  setDevtoolsHook,
  shallowRef,
  Teleport,
} from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installDevtoolsHook } from '../../../packages/kit/src/hook/install'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { applyComponentTreePatches } from '../../../packages/client/src/utils/component-tree-patches'

let app: App | undefined
let runtime: DevtoolsRuntime | undefined
let installed: InstalledDevtoolsHook | undefined

afterEach(() => {
  app?.unmount()
  installed?.dispose()
  runtime?.dispose()
  setDevtoolsHook(undefined!, {})
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

// Mounts `render` and returns the nodes a panel shows after applying live patches only.
async function mountLiveTree(render: () => unknown) {
  runtime = createDevtoolsRuntime({ budget: { components: { updateDebounceMs: 0 } } })
  installed = installDevtoolsHook({ runtime, target: {} })
  vi.stubGlobal('__VUE_DEVTOOLS_GLOBAL_HOOK__', installed.hook)
  setDevtoolsHook(installed.hook as never, globalThis)
  app = createApp({ name: 'Root', render })
  const el = document.createElement('div')
  document.body.append(el)
  app.mount(el)
  await nextTick()

  let nodes: ComponentTreeNodeSnapshot[] = runtime.components.snapshot().nodes
  runtime.subscribe('components:treePatched', (event) => {
    nodes = applyComponentTreePatches(nodes, event.patches)
  })
  return () => nodes
}

async function settle() {
  await nextTick()
  await runtime!.scheduler.flush()
}

const First = defineComponent({ name: 'First', render: () => h('i') })
const Second = defineComponent({ name: 'Second', render: () => h('b') })

describe('live component tree order', () => {
  it('follows a keyed reorder without a new snapshot', async () => {
    const items = ref(['a', 'b', 'c'])
    const Item = defineComponent({ name: 'Item', render: () => h('i') })
    const nodes = await mountLiveTree(() =>
      h(
        'div',
        items.value.map((key) => h(Item, { key })),
      ),
    )
    const keys = () =>
      nodes()
        .filter((node) => node.name === 'Item')
        .map((node) => node.renderKey)
    expect(keys()).toEqual(["'a'", "'b'", "'c'"])

    items.value = ['c', 'b', 'a']
    await settle()
    expect(keys()).toEqual(["'c'", "'b'", "'a'"])
  })

  it('places a component that replaces a v-if placeholder before its sibling', async () => {
    const show = ref(false)
    // `null` renders the same comment placeholder as a falsy `v-if`.
    const nodes = await mountLiveTree(() => h('div', [show.value ? h(First) : null, h(Second)]))
    const names = () => nodes().map((node) => node.name)
    expect(names()).toEqual(['Root', 'Second'])

    for (let i = 0; i < 2; i++) {
      show.value = true
      await settle()
      expect(names()).toEqual(['Root', 'First', 'Second'])

      show.value = false
      await settle()
      expect(names()).toEqual(['Root', 'Second'])
    }
  })

  it.each([
    ['nothing', () => null],
    ['only text', () => 'text'],
    ['a teleport', () => h(Teleport, { to: 'body' }, h('p'))],
  ])('keeps an inserted component last when it renders %s', async (_, render) => {
    const show = ref(false)
    const Last = defineComponent({ name: 'Last', render })
    const nodes = await mountLiveTree(() =>
      h('div', [h(First), h(Second), h(First), show.value ? h(Last) : null]),
    )

    show.value = true
    await settle()
    expect(nodes().map((node) => node.name)).toEqual(['Root', 'First', 'Second', 'First', 'Last'])
  })

  it('keeps the active KeepAlive child before the inactive ones', async () => {
    const Third = defineComponent({ name: 'Third', render: () => h('u') })
    const current = shallowRef(First)
    const nodes = await mountLiveTree(() => h(KeepAlive, null, { default: () => h(current.value) }))
    const active = () => nodes()[2]?.name
    expect(active()).toBe('First')

    for (const next of [Second, Third, First, Third, Second]) {
      current.value = next
      await settle()
      expect(active()).toBe(next.name)
    }
  })

  it('places many inserted components with one reorder', async () => {
    const show = ref(false)
    const rows = [0, 1, 2]
    const nodes = await mountLiveTree(() =>
      h(
        'div',
        rows.flatMap(() => [show.value ? h(First) : null, h(Second)]),
      ),
    )
    const reorders: unknown[] = []
    runtime!.subscribe('components:treePatched', (event) => {
      reorders.push(...event.patches.filter((patch) => patch.op === 'reorder'))
    })

    show.value = true
    await settle()
    expect(
      nodes()
        .slice(1)
        .map((node) => node.name),
    ).toEqual(rows.flatMap(() => ['First', 'Second']))
    expect(reorders).toHaveLength(1)
  })
})
