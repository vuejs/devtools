import { expect, it } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../../fixtures'

it('loads wide levels on demand without losing children or limiting plugin visits', async () => {
  const runtime = createDevtoolsRuntime()
  const { app } = createComponentTreeFixture(601, { branching: 600 })
  runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
  const query = { type: 'components:treeSnapshot', appId: 'app:0' } as const
  const limited = { ...query, payload: { maxInitialNodes: 512 } }
  try {
    const first = await runtime.query(limited)
    expect(first.truncated).toBe(true)
    expect(first.nodes).toHaveLength(1)
    expect(first.nodes[0]?.childCount).toBe(600)
    const componentId = first.nodes[0]!.id
    const children: string[] = []
    let cursor: string | undefined
    do {
      const page = await runtime.query({
        type: 'components:treeChildren',
        appId: query.appId,
        payload: { componentId, cursor },
      })
      children.push(...page.nodes.map((node) => node.id))
      cursor = page.cursor
    } while (cursor)
    expect(children).toHaveLength(600)
    const full = await runtime.query(query)
    const ids = new Set(full.nodes.map((node) => node.id))
    expect(ids).toEqual(new Set([componentId, ...children]))
    expect(children).toEqual(Array.from({ length: 600 }, (_, i) => `app:0:${i + 1}`))

    let visits = 0
    runtime.setPluginHookRunner(async (hook) => {
      if (hook === 'visitComponentTree') visits++
    })
    expect((await runtime.query(limited)).nodes).toHaveLength(601)
    expect(visits).toBe(601)
  } finally {
    runtime.dispose()
  }
})
