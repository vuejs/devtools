import { expect, it } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../../fixtures'

it('stops refreshing after the last match and can still find later nodes', async () => {
  const runtime = createDevtoolsRuntime()
  const { app, instances } = createComponentTreeFixture(151, { branching: 150 })
  runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
  try {
    const search = (filter: string) =>
      runtime.query({ type: 'components:search', appId: 'app:0', payload: { filter } })
    const first = await search('FIXTURECOMPONENT')
    expect(first.nodes).toHaveLength(100)
    expect(first.nodes[99]?.name).toBe('FixtureComponent99')
    expect(runtime.registry.getComponentId(instances[100]!)).toBeUndefined()

    const last = await search('150.VUE')
    expect(last.nodes.map((node) => node.name)).toEqual(['FixtureComponent150'])
    expect((await search('missing')).nodes).toEqual([])
    expect((await search('')).nodes[0]?.name).toBe('FixtureRoot')
  } finally {
    runtime.dispose()
  }
})

it('counts only matching visitor tags toward the panel limit and leaves plain searches unchanged', async () => {
  const runtime = createDevtoolsRuntime()
  const { app, instances } = createComponentTreeFixture(151, { branching: 150 })
  runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
  let visits = 0
  runtime.setPluginHookRunner(async (_, payload) => {
    visits++
    const { treeNode } = payload as { treeNode: { parentId?: string; tags: { label: string }[] } }
    if (treeNode.parentId) treeNode.tags.push({ label: 'Decorated' })
  })
  try {
    const query = { type: 'components:search', appId: 'app:0' } as const
    const filter = 'decorated'
    const result = await runtime.query({
      ...query,
      payload: { filter, terms: [{ field: 'all', value: 'DECORATED' }], includeAncestors: true },
    })
    expect(result.nodes).toHaveLength(101)
    expect(result.nodes[100]?.name).toBe('FixtureComponent100')
    expect(visits).toBe(101)
    expect(runtime.registry.getComponentId(instances[101]!)).toBeUndefined()
    expect((await runtime.query({ ...query, payload: { filter } })).nodes).toEqual([])
    expect(visits).toBe(101)
  } finally {
    runtime.dispose()
  }
})
