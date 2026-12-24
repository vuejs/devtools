import { describe, expect, it, vi } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'

interface MockInstance {
  uid: number
  type: { name: string }
  parent: MockInstance | null
  subTree?: {
    component?: MockInstance
    children?: Array<{ component?: MockInstance }>
  }
}

function makeInstance(uid: number, name: string, parent: MockInstance | null): MockInstance {
  return { uid, type: { name }, parent }
}

describe('ComponentTreeStore.search ancestor deduplication', () => {
  it('materializes shared ancestors only once across multiple search matches', () => {
    const runtime = createDevtoolsRuntime()
    const root = makeInstance(0, 'App', null)
    let parent = root
    for (let depth = 1; depth <= 15; depth++) {
      const next = makeInstance(depth, `Wrapper${depth}`, parent)
      parent.subTree = { component: next }
      parent = next
    }
    const leaves: Array<{ component: MockInstance }> = []
    for (let i = 0; i < 40; i++) {
      leaves.push({ component: makeInstance(100 + i, `MatchBtn${i}`, parent) })
    }
    parent.subTree = { children: leaves }

    const app = { _instance: root, version: '3.5.0' }
    runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: Date.now() })
    const appId = runtime.registry.listApps()[0]!.id

    const ensureSpy = vi.spyOn(runtime.registry, 'ensureComponent')
    const result = runtime.components.search(appId, 'MatchBtn', 40, true)

    // 16 shared ancestors (App + Wrapper1..15) + 40 matched leaves = 56 calls
    // instead of 40 * 17 = 680 calls without deduplication.
    expect(result.nodes).toHaveLength(56)
    expect(ensureSpy).toHaveBeenCalledTimes(56)
  })
})
