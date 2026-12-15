import { yieldToMain } from './yield'
import type {
  AppRecord,
  ComponentRecord,
  ComponentSnapshot,
  RuntimeRegistry,
  WalkedComponentChild,
} from './registry'
import type { InstanceRef } from './types'
import type { ComponentTreeSnapshot } from './components'
import { ComponentDomOrderCache } from './registry'
import { measureRuntimeMessageBytes } from '../rpc/event-buffer'

export type Checkpoint = () => Promise<void> | undefined

export interface VisitorNode {
  record: ComponentRecord
  node: ComponentSnapshot
  depth: number
  children: WalkedComponentChild[]
}

// The draft owns its node objects. No visibility or expansion state is exposed
// to live updates while the request is suspended.
export async function readVisitorTree(
  registry: RuntimeRegistry,
  app: AppRecord,
  maxDepth: number,
  toNode: (record: ComponentRecord) => ComponentSnapshot,
  compare: (a: ComponentSnapshot, b: ComponentSnapshot) => number,
  seen: Set<InstanceRef>,
  isCurrent: () => boolean,
  invalidated: () => boolean,
  checkpoint?: Checkpoint,
) {
  const ordered: VisitorNode[] = []
  const cache = new ComponentDomOrderCache(true)
  const time = Date.now()
  const root =
    app.rootInstance &&
    registry.ensureComponent(
      app.id,
      app.rootInstance,
      undefined,
      time,
      'root',
      { isDetached: !isCurrent() },
      cache,
    )
  try {
    const stack: VisitorNode[] =
      root && !root.hidden ? [{ record: root, node: toNode(root), depth: 0, children: [] }] : []
    if (root) seen.add(root.instance)
    while (stack.length && !invalidated()) {
      const entry = stack.pop()!
      const { record, node, depth } = entry
      ordered.push(entry)
      const children = checkpoint
        ? await registry.readSnapshotChildren(record, checkpoint, invalidated)
        : registry.getComponentChildren(record)
      if (invalidated()) break
      entry.children = children
      if (depth < maxDepth && children.length) {
        const siblings: VisitorNode[] = []
        for (const child of children) {
          if (invalidated()) break
          if (seen.has(child.instance)) continue
          seen.add(child.instance)
          const next = registry.ensureComponent(
            app.id,
            child.instance,
            record.instance,
            time,
            undefined,
            {
              isDetached: !isCurrent(),
              inactive: record.inactive || child.inactive,
              tags: child.tags,
              renderKey: child.renderKey,
            },
            cache,
          )
          if (next && !next.hidden)
            siblings.push({ record: next, node: toNode(next), depth: depth + 1, children: [] })
          const pause = checkpoint?.()
          if (pause) {
            await pause
            if (invalidated()) break
            cache.preparePage()
          }
        }
        if (invalidated()) break
        // Hidden or destroyed KeepAlive entries must not inflate the visible count.
        node.childCount = siblings.length
        if (siblings.length !== children.length) {
          const included = new Set(siblings.map(({ record }) => record.instance))
          entry.children = children.filter(({ instance }) => included.delete(instance))
        }
        siblings.sort((a, b) => compare(a.node, b.node))
        for (let i = siblings.length - 1; i >= 0; i--) stack.push(siblings[i]!)
      } else {
        node.childCount = registry.getComponentChildCount(record, children)
      }
      const pause = checkpoint?.()
      if (pause) {
        await pause
        if (invalidated()) break
        cache.preparePage()
      }
    }
    return ordered
  } finally {
    cache.dispose()
  }
}

// Measure small groups at each depth. Once a complete level cannot fit, no
// deeper level can be included. Hook output is never re-serialized for a
// shallower candidate. The envelope already includes the empty array.
export async function fitVisitorTree(
  snapshot: ComponentTreeSnapshot,
  entries: VisitorNode[],
  maxDepth: number,
  limit: number,
  checkpoint: Checkpoint,
  invalidated: () => boolean,
) {
  const unit = typeof TextEncoder === 'undefined' ? 2 : 1
  const envelope = { ...snapshot, nodes: [] }
  const full = measureRuntimeMessageBytes(envelope)
  const truncated = measureRuntimeMessageBytes({ ...envelope, truncated: true })
  const buckets: ComponentSnapshot[][] = []
  const bytes: number[] = []
  let cutoff = maxDepth
  let lowerBound = full
  function measure(depth: number) {
    const group = buckets[depth]
    if (!group?.length) return
    // Replace the group's brackets by one separator. The first separator
    // is removed when summing the levels.
    const size = measureRuntimeMessageBytes(group) - unit
    bytes[depth] = (bytes[depth] ?? 0) + size
    lowerBound += size
    group.length = 0
    if (lowerBound - unit <= limit) return
    let total = truncated - unit
    for (let level = 0; level <= cutoff; level++) {
      total += bytes[level] ?? 0
      if (total > limit) {
        cutoff = Math.max(0, level - 1)
        break
      }
    }
  }
  for (const { node, depth } of entries) {
    if (depth > cutoff) continue
    const group = (buckets[depth] ??= [])
    group.push(node)
    if (group.length === 256) measure(depth)
    const pause = checkpoint()
    if (pause) {
      await pause
      if (invalidated()) return 0
    }
  }
  for (let depth = 0; depth <= cutoff; depth++) measure(depth)
  if (lowerBound - unit <= limit) return maxDepth
  snapshot.truncated = true
  snapshot.nodes = []
  for (const entry of entries) {
    if (entry.depth <= cutoff) snapshot.nodes.push(entry.node)
    const pause = checkpoint()
    if (pause) {
      await pause
      if (invalidated()) return 0
    }
  }
  return cutoff
}

// A scheduler continuation can run ahead of painting. Also give the browser a
// frame opportunity on long walks, without waiting indefinitely in a hidden tab.
export function createTreeSlice() {
  let frame = performance.now()
  let started = frame
  let count = 0
  return function checkpoint(): Promise<void> | undefined {
    if (++count % 64 || performance.now() - started < 2) return
    return resume()
  }

  async function resume() {
    if (
      performance.now() - frame >= 11 &&
      typeof requestAnimationFrame === 'function' &&
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible'
    ) {
      await new Promise<void>((resolve) => {
        const id = requestAnimationFrame(() => {
          clearTimeout(timeout)
          resolve()
        })
        const timeout = setTimeout(() => {
          cancelAnimationFrame(id)
          resolve()
        }, 40)
      })
      frame = performance.now()
    }
    await yieldToMain()
    started = performance.now()
  }
}
