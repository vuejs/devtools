import { expect, it, vi } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import type { ComponentSnapshot } from '../../../packages/kit/src/runtime/registry'
import { createComponentTreeFixture } from '../../fixtures'
import { measureRuntimeMessageBytes } from '../../../packages/kit/src/rpc/event-buffer'

const appId = 'app:0'
const query = { type: 'components:treeSnapshot', appId } as const
function setup(count = 12, maxMessageBytes = 2 * 1024 * 1024) {
  const runtime = createDevtoolsRuntime({ budget: { transport: { maxMessageBytes } } })
  const { app, instances } = createComponentTreeFixture(count, { branching: count })
  runtime.dispatch({ type: 'app:init', app, time: 1, version: '3.5.0', vueTypes: {} })
  return { runtime, app, instances, root: app._instance }
}

type Payload = { treeNode: ComponentSnapshot; componentInstance: object }

it('reconciles replacements during an async visit without replaying plugins', async () => {
  const { runtime, root, instances } = setup()
  const calls = new Set<object>()
  const removed = instances[1]!
  const added = { ...removed, uid: 33 }
  runtime.setPluginHookRunner(async (_, payload) => {
    const { treeNode, componentInstance } = payload as Payload
    expect(calls.has(componentInstance)).toBe(false)
    calls.add(componentInstance)
    treeNode.tags!.push({ label: 'once' })
    if (componentInstance === removed) {
      await Promise.resolve()
      root.subTree.children.splice(0, 1, { component: added })
      runtime.dispatch({ type: 'component:remove', appId, instance: removed, time: 2 })
      runtime.dispatch({ type: 'component:add', appId, instance: added, parent: root, time: 3 })
    }
  })
  try {
    const { nodes } = await runtime.query(query)
    expect(calls.size).toBe(13)
    expect(calls.has(added)).toBe(true)
    expect(nodes.map((n) => n.id)).toContain('app:0:33')
    expect(nodes.map((n) => n.id)).not.toContain('app:0:1')
    expect(nodes[0]?.childCount).toBe(11)
    expect(nodes.every((n) => n.tags?.length === 1)).toBe(true)
    calls.clear()
    await runtime.query(query)
    expect(calls.size).toBe(12)
  } finally {
    runtime.dispose()
  }
})

it('preserves independent plugin edits and only publishes the newer concurrent query', async () => {
  const { runtime } = setup()
  let start!: () => void
  const started = new Promise<void>((resolve) => {
    start = resolve
  })
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  runtime.setPluginHookRunner(async (_, payload) => {
    const { treeNode, filter } = payload as Payload & { filter: string }
    if (filter === 'old' && treeNode.id === 'app:0:root') {
      start()
      await gate
    }
    treeNode.tags!.push({ label: filter })
  })
  try {
    const first = runtime.query({ ...query, payload: { filter: 'old' } })
    await started
    expect(runtime.components.isVisible(appId, 'app:0:1')).toBe(false)
    const second = await runtime.query({ ...query, payload: { filter: 'new' } })
    release()
    const earlier = await first
    expect(second.nodes[0]!.tags).toEqual([{ label: 'new' }])
    expect(earlier.nodes[0]!.tags).toEqual([{ label: 'old' }])
    expect(runtime.components.getVersion(appId)).toBe(second.version)
  } finally {
    release()
    runtime.dispose()
  }
})

it.each(['disconnect', 'unmount'] as const)(
  'does not publish after %s during traversal',
  async (kind) => {
    const { runtime, app } = setup()
    const hook = vi.fn(async () => {
      if (kind === 'unmount') runtime.dispatch({ type: 'app:unmount', app, time: 2 })
      else runtime.setCollectionActive(false, 0)
    })
    runtime.setPluginHookRunner(hook)
    try {
      expect((await runtime.query(query)).nodes).toEqual([])
      expect(hook).toHaveBeenCalledOnce()
      expect(runtime.components.isVisible(appId, 'app:0:1')).toBe(false)
    } finally {
      runtime.dispose()
    }
  },
)

it('counts the envelope and UTF-8 separators across decorated blocks exactly', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1000)
  async function read(bytes?: number) {
    const { runtime } = setup(701, bytes)
    const hook = vi.fn(async (_: string, payload: unknown) => {
      const { treeNode } = payload as Payload
      treeNode.tags!.push({ label: '🔥组件' })
    })
    runtime.setPluginHookRunner(hook)
    try {
      const snapshot = await runtime.query(query)
      expect(hook).toHaveBeenCalledTimes(701)
      return snapshot
    } finally {
      runtime.dispose()
    }
  }
  try {
    const size = measureRuntimeMessageBytes(await read())
    expect((await read(size)).nodes).toHaveLength(701)
    expect((await read(size - 1)).nodes).toHaveLength(1)
  } finally {
    vi.restoreAllMocks()
  }
})

it('retains every pending instance after truncation and handles a subsequent removal', async () => {
  const { runtime, root, instances } = setup(501, 2048)
  const seen = new Set<object>()
  runtime.setPluginHookRunner(async (_, payload) => {
    const { componentInstance } = payload as Payload
    expect(seen.has(componentInstance)).toBe(false)
    seen.add(componentInstance)
    if (seen.size === 4) {
      const gone = root.subTree.children.pop()!.component
      runtime.dispatch({ type: 'component:remove', appId, instance: gone, time: 2 })
    }
  })
  try {
    const t = await runtime.query(query)
    expect(t.truncated).toBe(true)
    expect(t.nodes[0]?.childCount).toBe(499)
    expect(seen.size).toBe(500)
    root.subTree.children.shift()
    runtime.dispatch({ type: 'component:remove', appId, instance: instances[1]!, time: 3 })
    expect(t.nodes[0]?.childCount).toBe(498)
  } finally {
    runtime.dispose()
  }
})
