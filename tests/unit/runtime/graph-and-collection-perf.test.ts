import { describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { buildComponentReactivityGraph } from '../../../packages/kit/src/runtime/state/reactivity-graph'

describe('reactivity graph bounds and large collection paging', () => {
  it('caps dependency traversal and avoids evaluating unaccessed computed refs', () => {
    const getter = vi.fn(() => 42)
    const count = ref(1)
    const unaccessed = computed(() => getter() + count.value)

    let head: Record<string, unknown> | undefined
    for (let i = 0; i < 500; i++) {
      head = {
        sub: { constructor: { name: 'ReactiveEffect' }, _value: i },
        nextSub: head,
      }
    }
    const hotRef = { __v_isRef: true, _value: 'hot', subs: head }

    let id = 0
    const graph = buildComponentReactivityGraph(
      { devtoolsRawSetupState: { unaccessed, hotRef } },
      () => `n${++id}`,
    )

    expect(getter).not.toHaveBeenCalled()
    expect(graph.nodes.find((node) => node.label === 'unaccessed')?.data.value).toBe('not accessed')
    expect(graph.nodes.length).toBeLessThanOrEqual(202)
  })

  it('slices large Map and Set pages lazily without copying the full collection', () => {
    const runtime = createDevtoolsRuntime()
    const bigMap = new Map<string, number>()
    const bigSet = new Set<string>()
    for (let i = 0; i < 3_000; i++) {
      bigMap.set(`k${i}`, i)
      bigSet.add(`v${i}`)
    }
    const root = { uid: 0, type: { name: 'Root' }, setupState: { bigMap, bigSet }, subTree: {} }
    runtime.dispatch({
      type: 'app:init',
      app: { _component: { name: 'App' }, _instance: root },
      version: '3.5.0',
      vueTypes: {},
      time: 1,
    })

    const mapPage1 = runtime.componentState.readStateValue('app:0:root', 'setup', ['bigMap'], {
      page: 1,
      pageSize: 2,
    })
    expect(mapPage1.found).toBe(true)
    if (mapPage1.found && mapPage1.value.kind === 'map') {
      expect(mapPage1.value.size).toBe(3_000)
      expect(mapPage1.value.preview.map((entry) => entry.key)).toEqual(['k0', 'k1'])
    }

    const mapPage2 = runtime.componentState.readStateValue('app:0:root', 'setup', ['bigMap'], {
      page: 2,
      pageSize: 2,
      snapshotId: mapPage1.found ? mapPage1.snapshotId : undefined,
    })
    expect(mapPage2.found).toBe(true)
    if (mapPage2.found && mapPage2.value.kind === 'map') {
      expect(mapPage2.value.preview.map((entry) => entry.key)).toEqual(['k2', 'k3'])
    }

    const setPage1 = runtime.componentState.readStateValue('app:0:root', 'setup', ['bigSet'], {
      page: 1,
      pageSize: 2,
    })
    expect(setPage1.found).toBe(true)
    if (setPage1.found && setPage1.value.kind === 'set') {
      expect(setPage1.value.size).toBe(3_000)
      expect(setPage1.value.preview.map((entry) => entry.key)).toEqual(['0', '1'])
    }
    runtime.dispose()
  })
})
