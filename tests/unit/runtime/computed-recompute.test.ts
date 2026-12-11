// @vitest-environment happy-dom

import type { App } from 'vue'
import { NOT_ACCESSED_COMPUTED_DISPLAY, type EncodedValue } from '../../../packages/kit/src/codec'
import type { ComponentStateSnapshotMessage } from '../../../packages/kit/src/protocol'
import type { InstalledDevtoolsHook } from '../../../packages/kit/src/hook/install'
import type { DevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import * as Vue35 from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Vue36 from 'vue-3.6/dist/vue.runtime-with-vapor.esm-browser.js'
import { installDevtoolsHook } from '../../../packages/kit/src/hook/install'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'

let app: App | Vue36.App | undefined
let runtime: DevtoolsRuntime | undefined
let installed: InstalledDevtoolsHook | undefined
let container: HTMLDivElement | undefined

afterEach(() => {
  app?.unmount()
  installed?.dispose()
  runtime?.dispose()
  container?.remove()
  app = undefined
  runtime = undefined
  installed = undefined
  container = undefined
  Vue35.setDevtoolsHook(undefined!, {})
  Vue36.setDevtoolsHook(undefined!, {})
  vi.unstubAllGlobals()
})

describe.each([Vue35, Vue36])('Options computed on Vue $version', (vue) => {
  it.each(['render', 'watch'] as const)(
    'reads and recomputes a value used by %s',
    async (consumer) => {
      let value = 6
      const getter = vi.fn(() => value)
      const { componentId } = await mountInspectableApp(
        vue.createApp({
          computed: { doubled: getter },
          watch: consumer === 'watch' ? { doubled() {} } : {},
          render(this: { doubled: number }) {
            return consumer === 'render' ? String(this.doubled) : 'idle'
          },
        }),
        vue,
      )
      value = 18
      expect(await readEncodedNumber(componentId, 'computed', 'doubled')).toBe(6)
      expect(getter).toHaveBeenCalledTimes(1)
      expect(await recompute(componentId, 'computed', 'doubled')).toEqual({ status: 1 })
      expect(await readEncodedNumber(componentId, 'computed', 'doubled')).toBe(18)
      expect(getter).toHaveBeenCalledTimes(2)
      await vue.nextTick()
      expect(container!.textContent).toBe(consumer === 'render' ? '18' : 'idle')
    },
  )

  it('recomputes the selected option when only a later option has been read', async () => {
    const first = vi.fn(() => 1)
    const second = vi.fn(() => 2)
    const { componentId } = await mountInspectableApp(
      vue.createApp({
        computed: { first, second },
        render(this: { second: number }) {
          return String(this.second)
        },
      }),
      vue,
    )
    await queryState(componentId)
    expect(first).not.toHaveBeenCalled()
    expect(await recompute(componentId, 'computed', 'first')).toEqual({ status: 1 })
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
    expect(await readEncodedNumber(componentId, 'computed', 'first')).toBe(1)
  })

  it('leaves a method-only computed alone when no sample is available', async () => {
    const getter = vi.fn(() => 7)
    const { componentId, vm } = await mountInspectableApp(
      vue.createApp({
        computed: { answer: getter },
        methods: {
          read(this: { answer: number }) {
            return this.answer
          },
        },
        render: () => 'idle',
      }),
      vue,
    )
    expect((vm as typeof vm & { read(): number }).read()).toBe(7)
    const { sections } = await queryState(componentId)
    expect(sections.find((s) => s.id === 'computed')?.entries[0].value).toMatchObject({
      kind: 'custom',
      display: NOT_ACCESSED_COMPUTED_DISPLAY,
    })
    expect(await recompute(componentId, 'computed', 'answer')).toMatchObject({ status: 0 })
    expect(getter).toHaveBeenCalledTimes(1)
  })
})

it('reads and recomputes an option accessed directly in the active Vue 3.6 scope', async () => {
  let value = 7
  const getter = vi.fn(() => value)
  const { componentId } = await mountInspectableApp(
    Vue36.createApp({
      computed: { answer: getter },
      created(this: { answer: number }) {
        expect(this.answer).toBe(7)
      },
      render: () => 'idle',
    }),
    Vue36,
  )
  value = 8
  expect(await readEncodedNumber(componentId, 'computed', 'answer')).toBe(7)
  expect(getter).toHaveBeenCalledTimes(1)
  expect(await recompute(componentId, 'computed', 'answer')).toEqual({ status: 1 })
  expect(await readEncodedNumber(componentId, 'computed', 'answer')).toBe(8)
  expect(getter).toHaveBeenCalledTimes(2)
})

function recompute(componentId: string, sectionId: 'computed' | 'setup', key: string) {
  return runtime!.command({
    type: 'values:recompute',
    payload: { componentId, path: [key], sectionId },
  })
}

describe('computed recompute', () => {
  it.each([1, undefined])(
    'keeps an unchanged result %s accessed after repeated recomputes',
    async (result) => {
      const getter = vi.fn(() => result)
      const { componentId } = await mountInspectableApp(
        Vue35.createApp({
          setup() {
            return { value: Vue35.computed(getter) }
          },
          render() {
            return Vue35.h('div', String(this.value))
          },
        }),
      )
      const initial = await queryState(componentId)
      for (let attempt = 0; attempt < 2; attempt++) {
        const runs = getter.mock.calls.length
        expect(
          await runtime!.command({
            type: 'values:recompute',
            payload: { componentId, path: ['value'], sectionId: 'setup' },
          }),
        ).toEqual({ status: 1 })
        expect(getter.mock.calls.length).toBeGreaterThan(runs)
        expect((await queryState(componentId)).sections).toEqual(initial.sections)
      }
    },
  )

  it('recomputes an exposed computed when setup returns a render function', async () => {
    const box = { n: 1 }
    const { componentId } = await mountInspectableApp(
      Vue35.createApp({
        name: 'ExposedComputedHost',
        setup(_, { expose }) {
          const doubled = Vue35.computed(() => box.n * 2)
          expose({ doubled })
          return () => Vue35.h('div', String(doubled.value))
        },
      }),
    )
    expect(await readEncodedNumber(componentId, 'setup', 'doubled')).toBe(2)
    box.n = 5
    expect(await readEncodedNumber(componentId, 'setup', 'doubled')).toBe(2)
    expect(await recompute(componentId, 'setup', 'doubled')).toEqual({ status: 1 })
    expect(await readEncodedNumber(componentId, 'setup', 'doubled')).toBe(10)
  })

  it.each([Vue35, Vue36])('updates the rendered setup computed on Vue $version', async (vue) => {
    // https://github.com/vuejs/devtools/issues/1041
    const box = { n: 1 }
    const computed: (getter: () => number) => Readonly<{ value: number }> = vue.computed
    const { componentId } = await mountInspectableApp(
      vue.createApp({
        setup() {
          return { doubled: computed(() => box.n * 2) }
        },
        render(this: { doubled: number }) {
          return String(this.doubled)
        },
      }),
      vue,
    )
    expect(container!.textContent).toBe('2')
    box.n = 5
    expect(await readEncodedNumber(componentId, 'setup', 'doubled')).toBe(2)
    expect(await recompute(componentId, 'setup', 'doubled')).toEqual({ status: 1 })
    await vue.nextTick()
    expect(await readEncodedNumber(componentId, 'setup', 'doubled')).toBe(10)
    expect(container!.textContent).toBe('10')
  })

  it('updates a Vapor render effect subscribed to the setup computed', async () => {
    let value = 1
    const { componentId } = await mountInspectableApp(
      Vue36.createVaporApp(
        Vue36.defineVaporComponent({
          setup() {
            return { doubled: Vue36.computed(() => value * 2) }
          },
          render(ctx: { doubled: number }) {
            const node = Vue36.template('<b></b>')() as HTMLElement
            Vue36.renderEffect(() => Vue36.setElementText(node, String(ctx.doubled)))
            return node
          },
        } as never),
      ),
      Vue36,
    )
    expect(container!.textContent).toBe('2')
    value = 5
    expect(await recompute(componentId, 'setup', 'doubled')).toEqual({ status: 1 })
    await Vue36.nextTick()
    expect(await readEncodedNumber(componentId, 'setup', 'doubled')).toBe(10)
    expect(container!.textContent).toBe('10')
  })

  it('invalidates computed chains before notifying synchronous Vue 3.6 subscribers', async () => {
    let value = 1
    const observed = vi.fn()
    const { componentId } = await mountInspectableApp(
      Vue36.createApp({
        setup() {
          const count = Vue36.computed(() => value)
          const doubled = Vue36.computed(() => count.value * 2)
          Vue36.watchSyncEffect(() => observed(count.value, doubled.value))
          return { count, doubled }
        },
        render(this: { doubled: number }) {
          return String(this.doubled)
        },
      }),
      Vue36,
    )
    value = 5
    expect(await recompute(componentId, 'setup', 'count')).toEqual({ status: 1 })
    await Vue36.nextTick()
    expect(observed.mock.calls).toEqual([
      [1, 2],
      [5, 10],
    ])
    expect(container!.textContent).toBe('10')
  })

  it('schedules a Vue 3.6 subscriber only once when a sync watcher changes its other dependency', async () => {
    let value = 1
    const scheduler = vi.fn()
    const { componentId } = await mountInspectableApp(
      Vue36.createApp({
        setup() {
          const count = Vue36.computed(() => value)
          const mirrored = Vue36.ref(value)
          Vue36.watch(count, (next) => (mirrored.value = next), { flush: 'sync' })
          Vue36.effect(() => count.value + mirrored.value, { scheduler })
          return { count, mirrored }
        },
        render(this: { mirrored: number }) {
          return String(this.mirrored)
        },
      }),
      Vue36,
    )
    expect(container!.textContent).toBe('1')
    for (const next of [5, 7]) {
      value = next
      expect(await recompute(componentId, 'setup', 'count')).toEqual({ status: 1 })
      await Vue36.nextTick()
      expect(await readEncodedNumber(componentId, 'setup', 'count')).toBe(next)
      expect(container!.textContent).toBe(String(next))
      expect(scheduler).toHaveBeenCalledTimes(1)
    }
  })

  it('still updates the page when another Vue 3.6 subscriber throws', async () => {
    let value = 1
    const { componentId } = await mountInspectableApp(
      Vue36.createApp({
        setup() {
          const count = Vue36.computed(() => value)
          Vue36.effect(() => count.value, {
            scheduler() {
              throw new Error('subscriber failed')
            },
          })
          return { count }
        },
        render(this: { count: number }) {
          return String(this.count)
        },
      }),
      Vue36,
    )
    value = 5
    expect(await recompute(componentId, 'setup', 'count')).toMatchObject({
      status: 0,
      error: 'subscriber failed',
    })
    await Vue36.nextTick()
    expect(container!.textContent).toBe('5')
  })

  it('isolates missing, unmounted, and non-computed recompute failures', async () => {
    // https://github.com/vuejs/devtools/issues/1041
    const { componentId } = await mountInspectableApp(
      Vue35.createApp({
        name: 'SetupRefHost',
        setup() {
          return { count: Vue35.ref(1) }
        },
        render() {
          return Vue35.h('div', String(this.count))
        },
      }),
    )

    expect(
      await runtime!.command({
        type: 'values:recompute',
        payload: { componentId: 'missing', path: ['count'], sectionId: 'setup' },
      }),
    ).toMatchObject({ status: 0 })
    expect(await recompute(componentId, 'setup', 'count')).toMatchObject({ status: 0 })

    app!.unmount()
    app = undefined
    await Vue35.nextTick()

    expect(await recompute(componentId, 'setup', 'count')).toMatchObject({ status: 0 })
  })
})

async function mountInspectableApp(
  testApp: App | Vue36.App,
  vue: typeof Vue35 | typeof Vue36 = Vue35,
) {
  runtime = createDevtoolsRuntime()
  installed = installDevtoolsHook({ runtime, target: {} })
  vi.stubGlobal('__VUE_DEVTOOLS_GLOBAL_HOOK__', installed.hook)
  app = testApp
  vue.setDevtoolsHook(installed.hook as never, globalThis)
  container = document.createElement('div')
  document.body.append(container)
  const vm = app.mount(container)
  await vue.nextTick()

  const snapshot = await runtime.query({
    appId: 'app:0',
    type: 'components:treeSnapshot',
  })
  const componentId = snapshot.nodes[0]?.id
  if (!componentId) throw new Error('Missing inspected component')
  return { componentId, vm }
}

async function readEncodedNumber(
  componentId: string,
  sectionId: string,
  key: string,
): Promise<number | undefined> {
  const state = await queryState(componentId)
  const value = state.sections
    .find((section) => section.id === sectionId)
    ?.entries.find((entry) => entry.key === key)?.value
  return encodedNumber(value)
}

async function queryState(componentId: string): Promise<ComponentStateSnapshotMessage> {
  const state = await runtime!.query({
    appId: 'app:0',
    payload: { componentId },
    type: 'components:stateSnapshot',
  })
  if (!state) throw new Error(`Missing state snapshot for ${componentId}`)
  return state
}

function encodedNumber(value: EncodedValue | undefined): number | undefined {
  return value?.kind === 'number' ? Number(value.value) : undefined
}
