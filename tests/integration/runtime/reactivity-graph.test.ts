// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'
// The package root resolves to a Node build without Vapor; the browser bundle includes it.
import {
  createApp,
  createComponent,
  createVaporApp,
  defineComponent,
  defineVaporComponent,
  h,
  ref,
  renderEffect,
  setText,
  template,
  txt,
} from 'vue-3.6/dist/vue.runtime-with-vapor.esm-browser.js'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import * as graphBuilder from '../../../packages/kit/src/runtime/state/reactivity-graph'

let app: ReturnType<typeof createApp> | ReturnType<typeof createVaporApp> | undefined

afterEach(() => {
  app?.unmount()
  app = undefined
  document.body.replaceChildren()
})

describe('component reactivity graph', () => {
  it.each([false, true])(
    'uses the requested graph option for state pages (inspect hook: %s)',
    async (withHook) => {
      const runtime = createDevtoolsRuntime()
      const count = ref(0)
      app = createApp(
        defineComponent({ setup: () => ({ count }), render: () => h('b', count.value) }),
      )
      app.mount(document.createElement('div'))
      runtime.dispatch({ type: 'app:init', app, version: app.version, vueTypes: {}, time: 1 })
      const inspect = vi.fn(async () => {})
      if (withHook) runtime.setPluginHookRunner(inspect)
      const build = vi.spyOn(graphBuilder, 'buildComponentReactivityGraph')
      try {
        for (const includeGraph of [false, true, undefined]) {
          build.mockClear()
          const result = await runtime.query({
            type: 'components:stateSnapshot',
            appId: 'app:0',
            payload: {
              componentId: 'app:0:root',
              page: 1,
              pageSize: 1,
              includeReactivityGraph: includeGraph,
            },
          })
          expect(result?.sections[0]?.entries[0]?.key).toBe('count')
          expect(build).toHaveBeenCalledTimes(includeGraph === false ? 0 : 1)
          if (includeGraph === false) expect(result?.reactivityGraph).toBeUndefined()
          else
            expect(result?.reactivityGraph?.nodes.some((node) => node.label === 'count')).toBe(true)
        }
        expect(inspect).toHaveBeenCalledTimes(withHook ? 3 : 0)
      } finally {
        runtime.dispose()
      }
    },
  )

  it.each(['Vapor', 'VDOM'])('attributes %s render effects to their owning component', (mode) => {
    const count = ref(0)
    if (mode === 'Vapor') {
      const Child = defineVaporComponent({
        name: 'Child',
        setup() {
          const node = template('<b> </b>')()
          const text = txt(node as ParentNode) as Text
          renderEffect(() => setText(text, String(count.value)))
          return node
        },
      })
      app = createVaporApp(
        defineVaporComponent({
          name: 'Parent',
          setup: () => ({ count }),
          render: () => createComponent(Child),
        } as never),
      )
    } else {
      const Child = defineComponent({ name: 'Child', setup: () => () => h('b', count.value) })
      app = createApp(
        defineComponent({
          name: 'Parent',
          setup: () => ({ count }),
          render: () => h(Child),
        }),
      )
    }

    const container = document.createElement('div')
    document.body.append(container)
    app.mount(container)
    let nextId = 0
    const graph = graphBuilder.buildComponentReactivityGraph(app._instance!, () => String(++nextId))
    const source = graph.nodes.find((node) => node.label === 'count')!
    const render = graph.nodes.find((node) => node.type === 'render')!

    expect(source).toMatchObject({ type: 'ref', label: 'count' })
    expect(render).toMatchObject({ label: 'Child render', data: { instanceName: 'Child' } })
    expect(graph.relationships).toContainEqual({
      id: `${source.id}->${render.id}`,
      from: source.id,
      to: render.id,
    })
  })
})
