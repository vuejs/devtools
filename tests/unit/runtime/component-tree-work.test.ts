import { strict as assert } from 'node:assert'
import { it } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture, createKeepAliveFixture } from '../../fixtures/runtime'

const appId = 'app:0'

it('skips child counts during byte estimation', async () => {
  const runtime = createDevtoolsRuntime()
  try {
    const { app } = createComponentTreeFixture(101, { branching: 100 })
    runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
    const count = runtime.registry.getComponentChildCount.bind(runtime.registry)
    const reads: string[] = []
    runtime.registry.getComponentChildCount = (record) => {
      reads.push(record.id)
      return count(record)
    }
    const snapshot = await runtime.query({ type: 'components:treeSnapshot', appId })
    assert.equal(snapshot.nodes.length, 101)
    assert.equal(snapshot.nodes[0]!.childCount, 100)
    assert.equal(reads.length, 101)
    assert.equal(new Set(reads).size, 101)
  } finally {
    runtime.dispose()
  }
})

it('only calls registered tree visitors, in order', async () => {
  const runtime = createDevtoolsRuntime()
  try {
    const { app } = createComponentTreeFixture(4)
    runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
    const visited: string[] = []
    let enabled = false
    runtime.setPluginHookRunner(
      async (key, payload) => {
        assert.equal(key, 'visitComponentTree')
        visited.push((payload as { treeNode: { id: string } }).treeNode.id)
      },
      () => enabled,
    )
    const payload = { filter: 'Fixture' }
    const search = { type: 'components:search', appId, payload } as const
    await runtime.query({ type: 'components:treeSnapshot', appId })
    await runtime.query(search)
    assert.deepEqual(visited, [])
    enabled = true
    const snapshot = await runtime.query({ type: 'components:treeSnapshot', appId })
    const results = await runtime.query(search)
    const expected = [...snapshot.nodes, ...results.nodes].map((node) => node.id)
    assert.deepEqual(visited, expected)
  } finally {
    runtime.dispose()
  }
})

it('appends detached nodes in insertion order', () => {
  const runtime = createDevtoolsRuntime()
  try {
    const { app } = createComponentTreeFixture(5)
    runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
    const records = runtime.registry.refreshComponentTree(appId)
    records[1]!.parentId = 'missing'
    records[3]!.parentId = 'missing'
    runtime.registry.refreshComponentTree = () => records
    const { nodes } = runtime.components.snapshot(appId)
    const ids = nodes.map((node) => node.id)
    assert.deepEqual(ids, ['app:0:root', 'app:0:2', 'app:0:4', 'app:0:1', 'app:0:3'])
  } finally {
    runtime.dispose()
  }
})

it('preserves Suspense tags and deduplicates KeepAlive children', () => {
  const runtime = createDevtoolsRuntime()
  try {
    const { app, active } = createKeepAliveFixture()
    const keepAlive = app._instance.subTree.children[0]!.component
    const activeBranch = { children: [null, 'text', { children: [{ component: active }] }] }
    Object.assign(keepAlive.subTree, { suspense: { activeBranch, isInFallback: true } })
    runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
    const { nodes } = runtime.components.snapshot(appId)
    assert.equal(nodes.length, 4)
    assert.equal(nodes[1]!.childCount, 2)
    const activeNode = nodes.find((node) => node.name === 'ActiveView')
    assert.equal(activeNode?.tags?.[0]?.label, 'suspense fallback')
    assert.equal(nodes.find((node) => node.name === 'CachedView')?.inactive, true)
  } finally {
    runtime.dispose()
  }
})

it('keeps key patches before a sibling moves', async () => {
  const runtime = createDevtoolsRuntime()
  try {
    const { app } = createComponentTreeFixture(4)
    runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
    runtime.components.snapshot(appId)
    const patches: unknown[] = []
    runtime.subscribe('components:treePatched', (event) => {
      for (const patch of event.patches) {
        if (patch.op !== 'update' || patch.id !== 'app:0:root') patches.push(patch)
      }
    })
    let move = false
    runtime.registry.refreshDomOrder = (child) => {
      assert('uid' in child && 'renderKey' in child)
      if (child.uid === 1) child.renderKey = move ? 'second' : 'first'
      if (move && child.uid === 3) child.domOrder = [-2]
    }
    async function update(time: number) {
      runtime.dispatch({ type: 'component:update', instance: app._instance, appId, time })
      await runtime.scheduler.flush()
    }
    await update(2)
    const first = { op: 'update', id: 'app:0:1', changes: { renderKey: 'first' } }
    assert.deepEqual(patches.splice(0), [first])
    move = true
    await update(3)
    assert.deepEqual(patches, [
      { op: 'update', id: 'app:0:1', changes: { renderKey: 'second' } },
      { op: 'update', id: 'app:0:3', changes: { domOrder: [-2] } },
      { op: 'reorder', parentId: 'app:0:root', children: ['app:0:3', 'app:0:1', 'app:0:2'] },
    ])
  } finally {
    runtime.dispose()
  }
})
