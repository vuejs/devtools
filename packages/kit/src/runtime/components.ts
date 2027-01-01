import {
  createTreeSlice,
  readVisitorTree,
  fitVisitorTree,
  type VisitorNode,
  type Checkpoint,
} from './visitor-tree'
import { markRuntimeMessageWithinBudget, measureRuntimeMessageBytes } from '../rpc/event-buffer'
import type { ComponentTreePatch, ComponentTreePageMessage } from '../protocol'
import type { AppId, ComponentId, InstanceRef, RuntimeEvent } from './types'
import type { RuntimeBudget } from './budget'
import type { AppRecord, ComponentRecord, ComponentSnapshot, RuntimeRegistry } from './registry'
import { ComponentDomOrderCache, type WalkedComponentChild } from './registry'
import { createComponentSnapshot } from './component-snapshot'
import { isVaporInstance } from './vapor'

const SEARCH_LIMIT = 100

type TreeVisitor = (node: ComponentSnapshot, instance: InstanceRef) => Promise<void>

interface VisitorEdits {
  changes: Partial<ComponentSnapshot>
  nativeTags: ComponentSnapshot['tags']
}

interface UpdateVisit {
  record: ComponentRecord
  changes?: Partial<ComponentSnapshot>
}

interface ComponentExpansion {
  parent: ComponentRecord
  children: WalkedComponentChild[]
  index: number
  page: number
  touchedAt: number
  domOrder: ComponentDomOrderCache
}

export interface ComponentTreeSnapshot {
  truncated?: true
  appId?: AppId
  version: number
  nodes: ComponentSnapshot[]
}

export interface ComponentTreePatchBatch {
  appId: AppId
  version: number
  patches: ComponentTreePatch[]
}

export class ComponentTreeStore {
  includePerfMetrics = false
  private visitorRequests = new Map<
    AppId,
    {
      seen: Set<InstanceRef>
      updated: Set<InstanceRef>
      isDirty: boolean
    }
  >()
  private readonly updateVisits = new Map<AppId, Map<InstanceRef, UpdateVisit>>()
  private readonly slowVisits = new WeakSet<InstanceRef>()
  private pendingVisitApps?: Set<AppId>
  private appVersions = new Map<AppId, number>()
  // Published snapshots only mutate childCount in place. Queued events serialize them at flush time.
  private nodesByApp = new Map<AppId, Map<ComponentId, ComponentSnapshot>>()
  private childrenByApp = new Map<AppId, Map<ComponentId | undefined, Set<ComponentId>>>()
  private visibleNodesByApp = new Map<AppId, Set<ComponentId>>()
  private expandedNodesByApp = new Map<AppId, Set<ComponentId>>()
  private searchGenerations = new Map<AppId, number>()
  private expansionSeed = 0
  private expansions = new Map<string, ComponentExpansion>()
  // Pagination materializes only part of a parent's children. Retain the rest
  // independently of the cursor so cancellation cannot make them disappear.
  private pendingChildren = new Map<ComponentId, { appId: AppId; instances: Set<InstanceRef> }>()
  private pendingParents = new WeakMap<InstanceRef, ComponentId>()
  private removedUnloaded = new WeakSet<InstanceRef>()

  constructor(
    private readonly registry: RuntimeRegistry,
    private readonly budget: RuntimeBudget['components'],
  ) {}

  syncApp(app: AppRecord): ComponentTreePatchBatch | undefined {
    const patches: ComponentTreePatch[] = []

    for (const record of app.components.values()) {
      patches.push(...this.upsert(record))
    }

    return this.commit(app.id, patches)
  }

  apply(
    event: RuntimeEvent,
    record?: ComponentRecord,
    edits?: VisitorEdits,
  ): ComponentTreePatchBatch | undefined {
    switch (event.type) {
      case 'component:add':
      case 'component:update': {
        if (!record) return
        const patches = this.upsert(record, true, edits)
        if (event.type === 'component:update') patches.push(...this.refreshChildOrder(record))

        const visible = this.getVisibleNodes(event.appId)
        const expanded = this.getExpandedNodes(event.appId)
        const wasVisible = visible.has(record.id)
        const parentVisible = !!record.parentId && visible.has(record.parentId)
        if (!wasVisible && this.budget.autoTrack && parentVisible && expanded.has(record.parentId!))
          visible.add(record.id)

        return this.commit(
          event.appId,
          patches.filter((patch) => this.isPatchVisible(event.appId, patch)),
        )
      }
      case 'component:remove': {
        if (record) this.updateVisits.get(event.appId)?.delete(record.instance)
        const pendingParent = event.instance ? this.removePendingChild(event.instance) : undefined
        if (pendingParent && (!record || !this.getNodes(event.appId).has(record.id))) {
          const patch = this.createChildCountPatch(event.appId, pendingParent)
          return patch && this.isPatchVisible(event.appId, patch)
            ? this.commit(event.appId, [patch])
            : undefined
        }
        if (!record || !this.getNodes(event.appId).has(record.id)) {
          const unloadedParent = this.resolveCollapsedParentId(
            event.appId,
            event.parent,
            event.instance,
          )
          if (
            unloadedParent &&
            event.instance &&
            !this.registry.isInstanceHidden(event.instance) &&
            !this.removedUnloaded.has(event.instance)
          ) {
            this.removedUnloaded.add(event.instance)
            const parent = this.getNodes(event.appId).get(unloadedParent)
            if (parent && (parent.childCount ?? 0) > 0) {
              parent.childCount = parent.childCount! - 1
              const patch: ComponentTreePatch = {
                op: 'update',
                id: unloadedParent,
                changes: { childCount: parent.childCount },
              }
              return this.isPatchVisible(event.appId, patch)
                ? this.commit(event.appId, [patch])
                : undefined
            }
          }
          if (!record) return
        }
        const visible = this.getVisibleNodes(event.appId)
        const wasVisible = visible.has(record.id)
        const patches = this.remove(record)
        const expanded = this.getExpandedNodes(event.appId)
        for (const patch of patches) {
          if (patch.op === 'remove') {
            visible.delete(patch.id)
            expanded.delete(patch.id)
          }
        }
        visible.delete(record.id)
        expanded.delete(record.id)
        return this.commit(
          event.appId,
          wasVisible
            ? patches.filter((patch) => this.isPatchVisible(event.appId, patch, record.id))
            : patches.filter(
                (patch) => patch.op === 'update' && this.getVisibleNodes(event.appId).has(patch.id),
              ),
        )
      }
      case 'app:unmount': {
        const app = this.registry.getAppByRef(event.app)
        if (!app) return
        this.nodesByApp.delete(app.id)
        this.childrenByApp.delete(app.id)
        this.appVersions.delete(app.id)
        this.visibleNodesByApp.delete(app.id)
        this.expandedNodesByApp.delete(app.id)
        return
      }
    }
  }

  search(
    appId: AppId | undefined,
    needle: string | ((node: ComponentSnapshot) => boolean),
    limit?: number,
    includeAncestors?: boolean,
  ): ComponentTreeSnapshot
  search(
    appId: AppId | undefined,
    needle: string | ((node: ComponentSnapshot) => boolean),
    limit: number | undefined,
    includeAncestors: boolean | undefined,
    options: { slice: true },
  ): Promise<ComponentTreeSnapshot>
  search(
    appId: AppId | undefined,
    needle: string | ((node: ComponentSnapshot) => boolean),
    limit = SEARCH_LIMIT,
    includeAncestors = false,
    options?: { slice?: boolean },
  ): ComponentTreeSnapshot | Promise<ComponentTreeSnapshot> {
    if (options?.slice) return this.searchSliced(appId, needle, limit, includeAncestors)
    const app = appId ? this.registry.getApp(appId) : this.registry.listApps()[0]
    if (!app?.rootInstance) return { appId: app?.id ?? appId, version: 0, nodes: [] }
    const query = typeof needle === 'string' ? needle.toLowerCase() : needle
    const nodes = new Map<ComponentId, ComponentSnapshot>()
    const seen = new Set<InstanceRef>()
    const domOrder = new ComponentDomOrderCache()
    const time = Date.now()
    let hits = 0

    interface SearchFrame {
      instance: InstanceRef
      parent: SearchFrame | undefined
      record?: ComponentRecord
      inactive?: boolean
      tags?: ComponentSnapshot['tags']
      renderKey?: unknown
    }

    const materializeChain = (frame: SearchFrame): ComponentRecord | undefined => {
      const chain: SearchFrame[] = []
      let current: SearchFrame | undefined = frame
      while (current && !current.record) {
        chain.push(current)
        current = current.parent
      }
      for (let i = chain.length - 1; i >= 0; i--) {
        const entry = chain[i]!
        entry.record = this.registry.ensureComponent(
          app.id,
          entry.instance,
          entry.parent?.instance,
          time,
          undefined,
          {
            inactive: entry.inactive,
            tags: entry.tags,
            renderKey: entry.renderKey,
          },
          domOrder,
        )
        if (!entry.record) return
      }
      return frame.record
    }

    const stack: SearchFrame[] = [{ instance: app.rootInstance, parent: undefined }]
    while (stack.length && hits < limit) {
      const frame = stack.pop()!
      if (seen.has(frame.instance) || !this.registry.isInstanceInspectable(frame.instance)) continue
      seen.add(frame.instance)

      let matched = false
      if (typeof query === 'function') {
        const parentId = frame.parent
          ? this.registry.getComponentId(frame.parent.instance)
          : undefined
        const candidate = this.registry.readLightweightSnapshot(app, frame.instance, parentId, {
          inactive: frame.inactive,
          tags: frame.tags,
          renderKey: frame.renderKey,
        })
        matched = query(candidate)
      } else {
        const { name, file } = this.registry.readInstanceNameAndFile(frame.instance)
        matched =
          name.toLowerCase().includes(query) || (file?.toLowerCase().includes(query) ?? false)
      }

      if (matched) {
        const record = materializeChain(frame)
        if (record && !record.hidden) {
          const path = includeAncestors ? this.componentPath(app.id, record.id) : [record]
          for (const entry of path) {
            if (!nodes.has(entry.id)) nodes.set(entry.id, this.toSnapshot(entry))
          }
          if (++hits >= limit) break
        }
      }

      const children = this.registry.getLiveInstanceChildren(frame.instance)
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i]!
        stack.push({
          instance: child.instance,
          parent: frame,
          inactive: frame.inactive || child.inactive,
          tags: child.tags,
          renderKey: child.renderKey,
        })
      }
    }

    return { appId: app.id, version: this.appVersions.get(app.id) ?? 0, nodes: [...nodes.values()] }
  }

  private async searchSliced(
    appId: AppId | undefined,
    needle: string | ((node: ComponentSnapshot) => boolean),
    limit: number,
    includeAncestors: boolean,
  ): Promise<ComponentTreeSnapshot> {
    const app = appId ? this.registry.getApp(appId) : this.registry.listApps()[0]
    if (!app?.rootInstance) return { appId: app?.id ?? appId, version: 0, nodes: [] }
    const generation = (this.searchGenerations.get(app.id) ?? 0) + 1
    this.searchGenerations.set(app.id, generation)
    const retired = () =>
      this.registry.getApp(app.id) !== app || this.searchGenerations.get(app.id) !== generation

    const query = typeof needle === 'string' ? needle.toLowerCase() : needle
    const nodes = new Map<ComponentId, ComponentSnapshot>()
    const seen = new Set<InstanceRef>()
    const checkpoint = createTreeSlice()
    const domOrder = new ComponentDomOrderCache(true)
    const time = Date.now()
    let hits = 0

    interface SearchFrame {
      instance: InstanceRef
      parent: SearchFrame | undefined
      inactive?: boolean
      tags?: ComponentSnapshot['tags']
      renderKey?: unknown
    }

    const materializeChain = (frame: SearchFrame): ComponentRecord | undefined => {
      const chain: SearchFrame[] = []
      let current: SearchFrame | undefined = frame
      while (current) {
        chain.push(current)
        current = current.parent
      }
      let parentRecord: ComponentRecord | undefined
      for (let i = chain.length - 1; i >= 0; i--) {
        const entry = chain[i]!
        parentRecord = this.registry.ensureComponent(
          app.id,
          entry.instance,
          entry.parent?.instance,
          time,
          undefined,
          {
            inactive: entry.inactive,
            tags: entry.tags,
            renderKey: entry.renderKey,
          },
          domOrder,
        )
        if (!parentRecord) return
      }
      return parentRecord
    }

    try {
      const stack: SearchFrame[] = [{ instance: app.rootInstance, parent: undefined }]
      while (stack.length && hits < limit && !retired()) {
        const frame = stack.pop()!
        if (seen.has(frame.instance) || !this.registry.isInstanceInspectable(frame.instance))
          continue
        seen.add(frame.instance)

        let matched = false
        if (typeof query === 'function') {
          const parentId = frame.parent
            ? this.registry.getComponentId(frame.parent.instance)
            : undefined
          const candidate = this.registry.readLightweightSnapshot(app, frame.instance, parentId, {
            inactive: frame.inactive,
            tags: frame.tags,
            renderKey: frame.renderKey,
          })
          matched = query(candidate)
        } else {
          const { name, file } = this.registry.readInstanceNameAndFile(frame.instance)
          matched =
            name.toLowerCase().includes(query) || (file?.toLowerCase().includes(query) ?? false)
        }

        if (matched) {
          const record = materializeChain(frame)
          if (record && !record.hidden) {
            const path = includeAncestors ? this.componentPath(app.id, record.id) : [record]
            for (const entry of path) {
              if (!nodes.has(entry.id)) nodes.set(entry.id, this.toSnapshot(entry))
            }
            if (++hits >= limit) break
          }
        }

        const children = this.registry.getLiveInstanceChildren(frame.instance)
        for (let i = children.length - 1; i >= 0; i--) {
          const child = children[i]!
          stack.push({
            instance: child.instance,
            parent: frame,
            inactive: frame.inactive || child.inactive,
            tags: child.tags,
            renderKey: child.renderKey,
          })
        }

        const pause = checkpoint()
        if (pause) {
          await pause
          domOrder.preparePage()
        }
      }
      return {
        appId: app.id,
        version: this.getVersion(app.id),
        nodes: retired() ? [] : [...nodes.values()],
      }
    } finally {
      domOrder.dispose()
    }
  }

  // Panel filters can match tags added by async visitors. Visit before
  // counting hits, and keep only the current path and the matching paths.
  async searchWithVisitor(
    app: AppRecord,
    options: {
      matches: (node: ComponentSnapshot) => boolean
      visit: TreeVisitor
      includeAncestors: boolean
    },
  ): Promise<ComponentTreeSnapshot> {
    const { matches, visit, includeAncestors } = options
    const appId = app.id
    const nodes = new Map<ComponentId, ComponentSnapshot>()
    const seen = new Set<InstanceRef>()
    const path: {
      node: ComponentSnapshot
      record: ComponentRecord
      children: WalkedComponentChild[]
      index: number
    }[] = []
    const cache = new ComponentDomOrderCache(true)
    const checkpoint = createTreeSlice()
    const requests = this.visitorRequests
    const retired = () => this.registry.getApp(appId) !== app || requests !== this.visitorRequests
    let hits = 0
    try {
      let record: ComponentRecord | undefined = this.registry.refreshComponentTree(appId, {
        maxDepth: 0,
      })[0]
      // Keep the DFS stack across plugin waits and scheduled tree slices.
      while ((record || path.length) && !retired()) {
        if (record && !record.hidden) {
          seen.add(record.instance)
          const children = await this.registry.readSnapshotChildren(record, checkpoint, retired)
          if (retired()) break
          const node = this.toSnapshot(record, false)
          node.childCount = this.registry.getComponentChildCount(record, children)
          node.tags = node.tags?.map((tag) => ({ ...tag }))
          await visit(node, record.instance)
          cache.preparePage()
          if (retired()) break
          if (app.components.get(node.id) === record) {
            if (matches(node)) {
              if (includeAncestors) {
                for (const parent of path) nodes.set(parent.node.id, parent.node)
              }
              nodes.set(node.id, node)
              if (++hits >= SEARCH_LIMIT) break
            }
            if (children.length) path.push({ node, record, children, index: 0 })
          }
        }
        record = undefined
        while (path.length && !record) {
          const parent = path[path.length - 1]!
          const child = parent.children[parent.index++]
          if (!child) {
            path.pop()
            continue
          }
          const pause = checkpoint()
          if (pause) {
            await pause
            cache.preparePage()
          }
          if (retired()) break
          if (seen.has(child.instance)) continue
          record = this.registry.refreshChild(parent.record, child, cache)
        }
      }
      return { appId, version: this.getVersion(appId), nodes: retired() ? [] : [...nodes.values()] }
    } finally {
      cache.dispose()
    }
  }

  snapshot(
    appId?: AppId,
    maxMessageBytes = Number.POSITIVE_INFINITY,
    maxInitialNodes = Number.POSITIVE_INFINITY,
  ): ComponentTreeSnapshot {
    const app = appId ? this.registry.getApp(appId) : this.registry.listApps()[0]
    if (!app) return { appId, version: 0, nodes: [] }

    this.visitorRequests.delete(app.id)
    this.updateVisits.delete(app.id)
    return this.registry.withSnapshotChildren(() =>
      this.collectSnapshot(app, maxMessageBytes, maxInitialNodes),
    )
  }

  private collectSnapshot(
    app: AppRecord,
    maxMessageBytes: number,
    maxInitialNodes: number,
  ): ComponentTreeSnapshot {
    // A soft limit must not hide levels the expansion API cannot reach.
    if (this.budget.maxExpandedDepth < this.budget.maxInitialDepth)
      maxInitialNodes = Number.POSITIVE_INFINITY
    const bounded = Number.isFinite(maxMessageBytes) || Number.isFinite(maxInitialNodes)
    const measureBytes = Number.isFinite(maxMessageBytes)
    const unit = typeof TextEncoder === 'undefined' ? 2 : 1
    // Minimum possible UTF-8 bytes for a serialized ComponentSnapshot (`{"id":"a","appId":"a","name":"a","updatedAt":0}`).
    const minNodeBytes = 47 * unit
    let maxDepth = this.budget.maxInitialDepth
    const time = Date.now()
    for (;;) {
      let count = 0
      let bytes = 0
      let exceeded = false
      let deepestVisited = 0
      const measureBatch: ComponentSnapshot[] = []
      const flushBatch = () => {
        if (!measureBatch.length) return
        // Subtract array brackets and separating commas to stay a strict lower bound.
        bytes += measureRuntimeMessageBytes(measureBatch) - unit * (measureBatch.length + 1)
        measureBatch.length = 0
      }
      const records = this.registry.refreshComponentTree(app.id, {
        maxDepth,
        time,
        shouldWalkChildren: bounded
          ? (_parent, children, childDepth) => {
              const remainingNodes = Number.isFinite(maxInitialNodes)
                ? Math.max(0, maxInitialNodes - count)
                : Number.POSITIVE_INFINITY
              const remainingByBytes = measureBytes
                ? Math.floor(Math.max(0, maxMessageBytes - bytes) / minNodeBytes)
                : Number.POSITIVE_INFINITY
              const maxAllowed = Math.min(remainingNodes, remainingByBytes)
              if (children.length <= maxAllowed) return true
              // Count only inspectable children so hidden nodes never trigger a false prune.
              let visibleChildren = 0
              for (const child of children) {
                if (this.registry.isInstanceInspectable(child.instance)) {
                  if (++visibleChildren > maxAllowed) {
                    deepestVisited = Math.max(deepestVisited, childDepth)
                    exceeded = true
                    return false
                  }
                }
              }
              return true
            }
          : undefined,
        continueAfter: bounded
          ? (record, depth) => {
              deepestVisited = Math.max(deepestVisited, depth)
              // Keep complete levels so every unloaded branch can use the existing
              // paged expansion path. The root must always be materialized.
              if (++count > maxInitialNodes && count > 1) {
                exceeded = true
                return false
              }
              if (measureBytes) {
                // Child counts can shrink while upserting hidden children. Excluding
                // them and the envelope gives a lower bound, never a false overflow.
                measureBatch.push(this.toSnapshot(record, false))
                if (measureBatch.length >= 64) {
                  flushBatch()
                  exceeded = bytes > maxMessageBytes
                  return !exceeded
                }
              }
              return true
            }
          : undefined,
      })
      if (!exceeded && measureBytes) {
        flushBatch()
        exceeded = bytes > maxMessageBytes
      }
      if (!exceeded || maxDepth === 0) {
        const snapshot = this.materializeSnapshot(app.id, records, maxDepth)
        if (maxDepth < this.budget.maxInitialDepth) snapshot.truncated = true
        if (!Number.isFinite(maxMessageBytes)) return snapshot
        if (measureRuntimeMessageBytes(snapshot) <= maxMessageBytes)
          return markRuntimeMessageWithinBudget(snapshot, maxMessageBytes)
        if (maxDepth === 0) return snapshot
      }
      // DFS may overflow at a shallow sibling after visiting a deeper branch.
      maxDepth = Math.max(0, deepestVisited - 1)
    }
  }

  private materializeSnapshot(
    appId: AppId,
    records: ComponentRecord[],
    maxDepth: number,
  ): ComponentTreeSnapshot {
    const visible = this.getVisibleNodes(appId)
    const expanded = this.getExpandedNodes(appId)
    // A reduced response must not retire nodes already paged by another panel.
    const reduced = maxDepth < this.budget.maxInitialDepth
    const listed = reduced ? new Set<ComponentId>() : visible
    if (!reduced) {
      visible.clear()
      expanded.clear()
      this.clearPendingChildren(appId)
    }

    const patches: ComponentTreePatch[] = []
    for (const record of records) {
      visible.add(record.id)
      if (reduced) listed.add(record.id)
      if (this.registry.getComponentDepth(record) < maxDepth) expanded.add(record.id)
      patches.push(...this.upsert(record))
    }
    if (!reduced) this.pruneToVisible(appId)
    this.commit(appId, patches)

    return {
      appId,
      version: this.appVersions.get(appId) ?? 0,
      nodes: this.readOrderedNodes(appId, listed),
    }
  }

  // Capture the last plugin edits before the registry refreshes the native record.
  // This avoids flashing undecorated fields while a slow visitor is pending.
  previousVisitorEdits(record: ComponentRecord) {
    const previous = this.nodesByApp.get(record.appId)?.get(record.id)
    if (!previous) return
    const raw = this.toSnapshot(record, false)
    raw.childCount = previous.childCount
    raw.updatedAt = previous.updatedAt
    const changes = diffComponentSnapshot(raw, previous)
    if (changes) return { changes, nativeTags: raw.tags }
  }

  scheduleUpdateVisit(
    record: ComponentRecord,
    visit: TreeVisitor,
    publish: (batch: ComponentTreePatchBatch) => void,
  ) {
    const { appId, instance } = record
    if (this.visitorRequests.has(appId)) return
    let visits = this.updateVisits.get(appId)
    if (!visits) this.updateVisits.set(appId, (visits = new Map()))
    visits.set(instance, { record })
    if (this.slowVisits.has(instance)) return
    if (this.pendingVisitApps) {
      this.pendingVisitApps.add(appId)
      return
    }
    // Start after the native scheduler's batch, outside its awaited tasks.
    const apps = new Set([appId])
    this.pendingVisitApps = apps
    setTimeout(() => void this.visitUpdates(apps, visit, publish), 0)
  }

  private async visitUpdates(
    apps: Set<AppId>,
    visit: TreeVisitor,
    publish: (batch: ComponentTreePatchBatch) => void,
  ) {
    const checkpoint = createTreeSlice()
    try {
      for (const appId of apps) {
        apps.delete(appId)
        const visits = this.updateVisits.get(appId)
        if (!visits) continue
        const currentNode = (record: ComponentRecord) =>
          this.isVisible(appId, record.id) &&
          this.registry.getComponent(record.id, appId) === record
            ? this.nodesByApp.get(appId)?.get(record.id)
            : undefined
        const completed: UpdateVisit[] = []
        const flush = () => {
          if (!completed.length || this.updateVisits.get(appId) !== visits) return
          const patches: ComponentTreePatch[] = []
          for (const work of completed) {
            const { record, changes } = work
            const { id, instance } = record
            if (visits.get(instance) !== work) continue
            visits.delete(instance)
            const current = currentNode(record)
            if (!current || !changes) continue
            if ('tags' in changes && !changes.tags) changes.tags = []
            this.getNodes(appId).set(id, { ...current, ...changes })
            patches.push({ op: 'update', id, changes })
          }
          completed.length = 0
          const batch = this.commit(appId, patches)
          if (batch) publish(batch)
        }
        // Fast hooks finish in order. A hook still pending on the next turn
        // keeps its own token but no longer holds up other instances.
        let deadline: Promise<void> | undefined
        for (const [instance, work] of visits) {
          if (this.updateVisits.get(appId) !== visits) break
          if (this.slowVisits.has(instance)) continue
          const previous = currentNode(work.record)
          if (!previous) {
            visits.delete(instance)
            continue
          }
          const node = copyVisitorNode(this.toSnapshot(work.record, false))
          node.childCount = previous.childCount
          let settled = false
          deadline ??= new Promise<void>((resolve) => setTimeout(resolve, 0))
          const result = visit(node, instance)
            .then(() => {
              // Child counts can change in place while the hook is pending.
              node.childCount = previous.childCount
              work.changes = diffComponentSnapshot(previous, node)
              if (work.changes) completed.push(work)
            })
            .catch((error) => {
              console.error('[vue-devtools] Component visitor failed', error)
            })
            .finally(() => {
              settled = true
              if (!work.changes && visits.get(instance) === work) visits.delete(instance)
              if (!this.slowVisits.delete(instance)) return
              flush()
              const next = this.updateVisits.get(appId)?.get(instance)
              if (next && next !== work) this.scheduleUpdateVisit(next.record, visit, publish)
            })
          await Promise.race([result, deadline])
          if (!settled) this.slowVisits.add(instance)
          const pause = checkpoint()
          if (!settled || pause) {
            flush()
            deadline = undefined
            if (pause) await pause
          }
        }
        flush()
        if (!visits.size && this.updateVisits.get(appId) === visits) this.updateVisits.delete(appId)
      }
    } finally {
      this.pendingVisitApps = undefined
    }
  }

  // A pause can hide any change. A render matters only after this walk has read it.
  invalidateVisitorSnapshot(appId?: AppId, instance?: InstanceRef): void {
    if (appId === undefined) {
      this.updateVisits.clear()
      for (const request of this.visitorRequests.values()) request.isDirty = true
      return
    }
    if (instance) this.updateVisits.get(appId)?.delete(instance)
    const request = this.visitorRequests.get(appId)
    if (!request) return
    if (!instance) request.isDirty = true
    else if (request.seen.has(instance)) request.updated.add(instance)
  }

  // Snapshot visitors can be asynchronous and may cause Vue to replace a
  // branch themselves. Reconcile against live membership, retaining exactly
  // one plugin result per instance for this request (never across queries).
  async visitorSnapshot(
    app: AppRecord,
    maxBytes: number,
    visit: TreeVisitor,
    watch: (invalidate: () => void) => () => void,
    onUnvisited?: (record: ComponentRecord) => void,
  ): Promise<ComponentTreeSnapshot> {
    const appId = app.id
    const token = { seen: new Set<InstanceRef>(), updated: new Set<InstanceRef>(), isDirty: false }
    const requests = this.visitorRequests
    this.updateVisits.delete(appId)
    requests.set(appId, token)
    const isCurrent = () => requests.get(appId) === token
    const decorated = new WeakMap<
      InstanceRef,
      { raw: ComponentSnapshot; visited: ComponentSnapshot }
    >()
    const slice = createTreeSlice()
    const stop = watch(() => {
      token.isDirty = true
    })
    const retired = () => this.registry.getApp(appId) !== app || requests !== this.visitorRequests
    const empty = { appId, version: 0, nodes: [] }
    let fallback: ComponentTreeSnapshot | undefined
    const lastAttempt = 4
    try {
      attempts: for (let attempt = 0; attempt <= lastAttempt && !retired(); attempt++) {
        token.isDirty = false
        token.seen.clear()
        token.updated.clear()
        // Stop yielding after two interruptions. The last walk reuses completed
        // visits but starts no more async hooks: each one could mount another row.
        const isFallback = attempt >= 2
        const invalidated = () => retired() || token.isDirty
        const checkpoint = isFallback ? () => undefined : slice
        const entries = await readVisitorTree(
          this.registry,
          app,
          this.budget.maxInitialDepth,
          (record) => this.toSnapshot(record, false),
          compareComponentOrder,
          token.seen,
          isCurrent,
          invalidated,
          isFallback ? undefined : slice,
        )
        if (invalidated()) continue
        const visitedNodes: ComponentSnapshot[] = []
        for (const entry of entries) {
          if (invalidated()) break
          const instance = entry.record.instance
          const previous = decorated.get(instance)
          if (previous) {
            // Reapply only plugin edits to the newly read native fields.
            Object.assign(entry.node, diffComponentSnapshot(previous.raw, previous.visited))
          } else if (attempt < lastAttempt) {
            const raw = entry.node
            const visited = copyVisitorNode(raw)
            await visit(visited, instance)
            decorated.set(instance, { raw, visited })
            entry.node = visited
            if (invalidated()) break
          }
          visitedNodes.push(entry.node)
          const pause = checkpoint()
          if (pause) await pause
        }
        if (invalidated()) continue
        // Allow one refit for a late edit or a wider version. Repeated
        // changes must also consume the retry budget.
        for (let fit = 0; ; fit++) {
          const snapshot: ComponentTreeSnapshot = {
            appId,
            version: this.getVersion(appId) + 1,
            nodes: visitedNodes,
          }
          const maxDepth = await this.fitSnapshot(snapshot, maxBytes, {
            entries,
            checkpoint,
            invalidated,
          })
          if (invalidated()) continue attempts
          if (!isCurrent()) return snapshot

          const nodes = new Map<ComponentId, ComponentSnapshot>()
          const children = new Map<ComponentId | undefined, Set<ComponentId>>()
          const expanded = new Set<ComponentId>()
          const visible = new Set<ComponentId>()
          const pending = new Map<ComponentId, Set<InstanceRef>>()
          const previousVisible = this.getVisibleNodes(appId)
          const previousExpanded = this.getExpandedNodes(appId)
          const previousChildren = this.getChildren(appId)
          const deeper: ComponentId[] = []
          function indexNode(
            id: ComponentId,
            parentId: ComponentId | undefined,
            node: ComponentSnapshot,
          ) {
            nodes.set(id, node)
            visible.add(id)
            let siblings = children.get(parentId)
            if (!siblings) children.set(parentId, (siblings = new Set()))
            siblings.add(id)
          }
          indexing: for (const { node, depth, children: branch, record } of entries) {
            // Limit the response without removing nodes tracked by other panels.
            const id = record.id
            if (depth > maxDepth && !previousVisible.has(id)) continue
            indexNode(id, record.parentId, node)
            if (depth < maxDepth || previousExpanded.has(id)) expanded.add(id)
            if (depth === this.budget.maxInitialDepth && previousChildren.has(id)) {
              for (const child of branch) {
                const childId = this.registry.getComponentId(child.instance)
                if (childId && previousVisible.has(childId)) deeper.push(childId)
              }
            }
            if (
              depth >= maxDepth &&
              branch.length &&
              ((snapshot.truncated && depth === maxDepth) || this.pendingChildren.has(id))
            ) {
              const instances = new Set<InstanceRef>()
              for (const child of branch) {
                instances.add(child.instance)
                const pause = checkpoint()
                if (pause) {
                  await pause
                  if (invalidated() || !isCurrent()) break indexing
                }
              }
              pending.set(id, instances)
            }
            const pause = checkpoint()
            if (pause) {
              await pause
              if (invalidated() || !isCurrent()) break
            }
          }
          if (invalidated()) continue attempts
          if (!isCurrent()) return snapshot
          // Pages may extend beyond the configured walk depth. Retain only
          // branches whose first child is still attached to the live frontier.
          for (const id of deeper) {
            const node = this.getNodes(appId).get(id)
            if (!node || !app.components.has(id) || visible.has(id)) continue
            indexNode(id, node.parentId, node)
            if (previousExpanded.has(id)) expanded.add(id)
            const page = this.pendingChildren.get(id)
            if (page) pending.set(id, page.instances)
            for (const child of previousChildren.get(id) ?? [])
              if (previousVisible.has(child)) deeper.push(child)
          }

          // An ordinary render need not restart the walk. Check the live child
          // sequence as a keyed reorder can report only an update on its parent.
          const updated = token.updated.size > 0
          if (updated) {
            for (const { record, node, children: branch } of entries) {
              if (!token.updated.delete(record.instance)) continue
              let live = this.registry.getComponentChildren(record)
              // The walk publishes the first occurrence of each child instance.
              if (live.length > branch.length) {
                const unique = new Set(live.map(({ instance }) => instance))
                live = live.filter(({ instance }) => unique.delete(instance))
              }
              if (
                live.length !== branch.length ||
                live.some(
                  (child, i) =>
                    child.instance !== branch[i]!.instance ||
                    child.inactive !== branch[i]!.inactive ||
                    child.renderKey !== branch[i]!.renderKey,
                )
              )
                continue attempts
              const parent = record.parentId
                ? app.components.get(record.parentId)?.instance
                : undefined
              const fresh = this.registry.ensureComponent(
                appId,
                record.instance,
                parent,
                Date.now(),
              )
              if (!fresh || fresh.hidden) continue attempts
              const previous = decorated.get(record.instance)
              const native = this.toSnapshot(fresh, false)
              native.childCount = node.childCount
              // The last walk may include new, undecorated instances.
              if (previous) {
                if (node === previous.visited) previous.visited = { ...node }
                Object.assign(native, diffComponentSnapshot(previous.raw, previous.visited))
              }
              Object.assign(node, native)
              if (!token.updated.size) break
            }
          }
          const measuredVersion = snapshot.version
          snapshot.version = this.getVersion(appId) + 1
          if (
            (updated || String(snapshot.version).length > String(measuredVersion).length) &&
            snapshot.nodes.length > 1 &&
            measureRuntimeMessageBytes(snapshot) > maxBytes
          ) {
            if (fit > 0) continue attempts
            continue
          }
          if (invalidated()) continue attempts
          if (!isCurrent()) return snapshot

          // Replace pending sets together: a newly complete level must not
          // double count children from an earlier, partial page.
          this.clearPendingChildren(appId)
          for (const [id, instances] of pending) {
            const known = children.get(id)
            // The truncated view can omit a child another panel already knows.
            // Keep the reverse lookup, but count its ID only once.
            for (const instance of instances) {
              this.pendingParents.set(instance, id)
              if (known?.has(this.registry.getComponentId(instance)!)) instances.delete(instance)
            }
            if (instances.size) this.pendingChildren.set(id, { appId, instances })
          }
          this.nodesByApp.set(appId, nodes)
          this.childrenByApp.set(appId, children)
          this.visibleNodesByApp.set(appId, visible)
          this.expandedNodesByApp.set(appId, expanded)
          this.appVersions.set(appId, snapshot.version)
          if (attempt === lastAttempt) fallback = snapshot
          return snapshot
        }
      }
      // Even the last async read and fit have microtask boundaries. If they
      // were invalidated, finish with one atomic native read while still current.
      if (retired() || !isCurrent()) return empty
      const snapshot = this.snapshot(appId)
      for (const node of snapshot.nodes) {
        const record = app.components.get(node.id)
        const previous = record && decorated.get(record.instance)
        if (previous) Object.assign(node, diffComponentSnapshot(previous.raw, previous.visited))
      }
      fallback = this.fitSnapshot(snapshot, maxBytes)
      return fallback
    } finally {
      stop()
      if (isCurrent()) requests.delete(appId)
      // Once the fallback is published, finish its missing decorations through
      // the same cancellable queue as subsequent renders.
      if (fallback && onUnvisited) {
        for (const node of fallback.nodes) {
          const record = app.components.get(node.id)
          if (record && !decorated.has(record.instance)) onUnvisited(record)
        }
      }
    }
  }

  fitSnapshot(snapshot: ComponentTreeSnapshot, maxMessageBytes: number): ComponentTreeSnapshot
  fitSnapshot(
    snapshot: ComponentTreeSnapshot,
    maxMessageBytes: number,
    draft: { entries: VisitorNode[]; checkpoint: Checkpoint; invalidated: () => boolean },
  ): Promise<number>
  fitSnapshot(
    snapshot: ComponentTreeSnapshot,
    maxMessageBytes: number,
    draft?: { entries: VisitorNode[]; checkpoint: Checkpoint; invalidated: () => boolean },
  ): ComponentTreeSnapshot | Promise<number> {
    if (draft)
      return fitVisitorTree(
        snapshot,
        draft.entries,
        this.budget.maxInitialDepth,
        maxMessageBytes,
        draft.checkpoint,
        draft.invalidated,
      )
    if (!snapshot.appId || measureRuntimeMessageBytes(snapshot) <= maxMessageBytes) return snapshot
    const appId = snapshot.appId
    snapshot.truncated = true
    let maxDepth = this.budget.maxInitialDepth
    // The decorated snapshot is already over budget. Only remeasure it after
    // removing nodes, as a wide tree can have several empty levels.
    while (maxDepth > 0) {
      const previousLength = snapshot.nodes.length
      maxDepth--
      snapshot.nodes = snapshot.nodes.filter((node) => {
        const record = this.registry.getComponent(node.id, appId)
        return record && this.registry.getComponentDepth(record) <= maxDepth
      })
      if (
        maxDepth > 0 &&
        snapshot.nodes.length < previousLength &&
        measureRuntimeMessageBytes(snapshot) <= maxMessageBytes
      )
        break
    }
    const visible = this.getVisibleNodes(appId)
    const expanded = this.getExpandedNodes(appId)
    visible.clear()
    expanded.clear()
    for (const node of snapshot.nodes) {
      visible.add(node.id)
      const record = this.registry.getComponent(node.id, appId)
      if (record && this.registry.getComponentDepth(record) < maxDepth) expanded.add(node.id)
    }
    this.clearPendingChildren(appId)
    this.pruneToVisible(appId)
    this.trackUnloadedChildren(appId)
    return snapshot
  }

  private trackUnloadedChildren(appId: AppId, listed = this.getVisibleNodes(appId)): void {
    for (const id of listed) {
      if (this.getExpandedNodes(appId).has(id)) continue
      const record = this.registry.getComponent(id, appId)
      if (!record) continue
      const children = this.registry.getComponentChildren(record)
      if (!children.length) continue
      const pending = this.collectPendingChildren(appId, id, children)
      if (pending.instances.size) this.pendingChildren.set(id, pending)
    }
  }

  private collectPendingChildren(appId: AppId, id: ComponentId, children: WalkedComponentChild[]) {
    const known = this.getChildren(appId).get(id)
    const instances = new Set<InstanceRef>()
    for (const { instance } of children) {
      if (known?.has(this.registry.getComponentId(instance)!)) continue
      instances.add(instance)
      this.pendingParents.set(instance, id)
    }
    return { appId, instances }
  }

  expand(appId: AppId, componentId: ComponentId): ComponentTreePatchBatch | undefined {
    const record = this.registry.getComponent(componentId, appId)
    if (!record || this.registry.getComponentDepth(record) >= this.budget.maxExpandedDepth) return

    this.visitorRequests.delete(appId)
    const visible = this.getVisibleNodes(appId)
    const expanded = this.getExpandedNodes(appId)
    expanded.add(componentId)
    const records = this.registry.refreshComponentTree(appId, {
      maxDepth: 1,
      rootComponentId: componentId,
    })
    const patches: ComponentTreePatch[] = []

    for (const child of records) {
      this.upsert(child)
      if (child.id === componentId || visible.has(child.id)) continue
      visible.add(child.id)
      patches.push({
        op: 'insert',
        parentId: child.parentId,
        node: this.toSnapshot(child),
      })
    }

    const parentPatch = this.createChildCountPatch(appId, componentId)
    if (parentPatch) patches.push(parentPatch)
    return this.commit(appId, patches)
  }

  // Pull one bounded page at a time. Replies are acknowledged by the next query,
  // rather than sent through the lossy timeline/event queue.
  readChildrenPage(
    appId: AppId,
    componentId: ComponentId,
    cursor: string | undefined,
    maxMessageBytes: number,
  ): ComponentTreePageMessage
  readChildrenPage(
    appId: AppId,
    componentId: ComponentId,
    cursor: string | undefined,
    maxMessageBytes: number,
    options?: { visit?: TreeVisitor },
  ): ComponentTreePageMessage | Promise<ComponentTreePageMessage>
  readChildrenPage(
    appId: AppId,
    componentId: ComponentId,
    cursor: string | undefined,
    maxMessageBytes: number,
    options?: { visit?: TreeVisitor },
  ): ComponentTreePageMessage | Promise<ComponentTreePageMessage> {
    const now = Date.now()
    for (const [key, value] of this.expansions) {
      if (now - value.touchedAt > 30_000) this.deleteExpansion(key)
    }
    const [cursorId, page] = cursor?.split(':') ?? []
    let id = cursorId
    let expansion = id ? this.expansions.get(id) : undefined
    if (cursor && (!expansion || Number(page) !== expansion.page))
      throw new Error('Component expansion expired; expand the node again')

    if (!expansion) {
      const parent = this.registry.getComponent(componentId, appId)
      if (!parent || this.registry.getComponentDepth(parent) >= this.budget.maxExpandedDepth)
        return { nodes: [] }
      if (this.expansions.size >= 32) throw new Error('Too many pending component expansions')
      id = String(++this.expansionSeed)
      expansion = {
        parent,
        children: this.registry.getComponentChildren(parent),
        index: 0,
        page: 0,
        touchedAt: now,
        domOrder: new ComponentDomOrderCache(true),
      }
      this.pendingChildren.set(
        componentId,
        this.collectPendingChildren(appId, componentId, expansion.children),
      )
      this.expansions.set(id, expansion)
      // Element-wrapped Vapor rows are tracked in mount order. Sort once
      // across page boundaries, yielding only for large asynchronous requests.
      if (isVaporInstance(parent.instance) && expansion.children.length > 1) {
        const rows: (WalkedComponentChild & Pick<ComponentRecord, 'domOrder'>)[] =
          expansion.children
        const checkpoint = options && rows.length >= 8192 ? createTreeSlice() : undefined
        const current = expansion
        let index = 0
        const prepare = (): ComponentTreePageMessage | Promise<ComponentTreePageMessage> => {
          if (this.expansions.get(id!) !== current) return { nodes: [] }
          while (index < rows.length) {
            this.registry.refreshDomOrder(rows[index++]!, current.domOrder)
            const pause = checkpoint?.()
            if (pause)
              return pause.then(() => {
                current.domOrder.preparePage()
                return prepare()
              })
          }
          rows.sort(
            (a, b) =>
              Number(!!a.inactive) - Number(!!b.inactive) ||
              compareIndexLists(a.domOrder ?? [], b.domOrder ?? []),
          )
          return this.readExpansionPage(current, id!, maxMessageBytes, options?.visit)
        }
        return prepare()
      }
    }

    if (expansion.parent.appId !== appId || expansion.parent.id !== componentId)
      throw new Error('Component expansion target changed')
    return this.readExpansionPage(expansion, id!, maxMessageBytes, options?.visit)
  }

  private readExpansionPage(
    expansion: ComponentExpansion,
    id: string,
    maxMessageBytes: number,
    visit?: TreeVisitor,
  ): ComponentTreePageMessage | Promise<ComponentTreePageMessage> {
    const { parent } = expansion
    const { appId, id: componentId } = parent
    if (this.registry.getComponent(componentId, appId) !== parent) {
      this.deleteExpansion(id)
      return { nodes: [] }
    }
    this.visitorRequests.delete(appId)
    this.getExpandedNodes(appId).add(componentId)
    expansion.touchedAt = Date.now()
    if (visit) return this.readVisitedPage(expansion, { id, maxMessageBytes, visit })
    const nodes: ComponentSnapshot[] = []
    const cache = expansion.domOrder
    cache.preparePage()
    const byteLimit = Math.min(128 * 1024, maxMessageBytes) - 256
    let bytes = 0
    const started = performance.now()
    while (expansion.index < expansion.children.length && nodes.length < 256) {
      const child = expansion.children[expansion.index]!
      const record = this.registry.refreshChild(parent, child, cache)
      if (record && !record.hidden) {
        const node = this.toSnapshot(record)
        const size = measureRuntimeMessageBytes(node) + 1
        if (size > byteLimit) {
          this.deleteExpansion(id)
          throw new Error('Component metadata exceeds the message budget')
        }
        if (bytes + size > byteLimit) break
        bytes += size
        // Always return the page, even if another client has already expanded it.
        this.upsert(record, false)
        this.getVisibleNodes(appId).add(record.id)
        nodes.push(node)
      }
      expansion.index++
      if (performance.now() - started >= 4) break
    }
    expansion.page++
    if (expansion.index >= expansion.children.length) {
      this.deleteExpansion(id)
      return markRuntimeMessageWithinBudget({ nodes }, maxMessageBytes)
    }
    return markRuntimeMessageWithinBudget(
      { nodes, cursor: `${id}:${expansion.page}` },
      maxMessageBytes,
    )
  }

  private async readVisitedPage(
    expansion: ComponentExpansion,
    options: { id: string; maxMessageBytes: number; visit: TreeVisitor },
  ): Promise<ComponentTreePageMessage> {
    const { id, maxMessageBytes, visit } = options
    const { parent, domOrder } = expansion
    const { appId } = parent
    const byteLimit = Math.min(128 * 1024, maxMessageBytes) - 256
    const nodes: ComponentSnapshot[] = []
    let bytes = 0
    const started = performance.now()
    // Consume the cursor before yielding to a plugin.
    expansion.page++
    domOrder.preparePage()
    while (expansion.index < expansion.children.length && nodes.length < 256) {
      const child = expansion.children[expansion.index]!
      const record = this.registry.refreshChild(parent, child, domOrder)
      if (record && !record.hidden) {
        const raw = this.toSnapshot(record)
        const node = copyVisitorNode(raw)
        await visit(node, record.instance)
        // Only completed visits extend the cursor's lifetime.
        expansion.touchedAt = Date.now()
        domOrder.preparePage()
        if (
          this.expansions.get(id) !== expansion ||
          this.registry.getComponent(parent.id, appId) !== parent
        ) {
          this.deleteExpansion(id)
          return { nodes }
        }
        if (this.registry.getComponent(record.id, appId) === record) {
          const size = measureRuntimeMessageBytes(node) + 1
          if (size > byteLimit) {
            this.deleteExpansion(id)
            throw new Error('Component metadata exceeds the message budget')
          }
          if (bytes + size > byteLimit) break
          bytes += size
          // A snapshot that started during the hook may already have indexed
          // this branch. Its draft must not overwrite the newly published page.
          this.visitorRequests.delete(appId)
          const changes = diffComponentSnapshot(raw, node)
          this.upsert(record, false, changes && { changes, nativeTags: raw.tags })
          this.getVisibleNodes(appId).add(record.id)
          nodes.push(node)
        }
      }
      expansion.index++
      if (performance.now() - started >= 4) break
    }
    if (expansion.index >= expansion.children.length) {
      this.deleteExpansion(id)
      return markRuntimeMessageWithinBudget({ nodes }, maxMessageBytes)
    }
    return markRuntimeMessageWithinBudget(
      { nodes, cursor: `${id}:${expansion.page}` },
      maxMessageBytes,
    )
  }

  cancelChildrenPage(appId: AppId, cursor: string): void {
    const id = cursor.split(':')[0]!
    if (this.expansions.get(id)?.parent.appId === appId) this.deleteExpansion(id)
  }

  private deleteExpansion(id: string): void {
    this.expansions.get(id)?.domOrder.dispose()
    this.expansions.delete(id)
  }

  resetTrackingCache(): void {
    this.updateVisits.clear()
    this.visitorRequests = new Map()
    for (const id of this.expansions.keys()) this.deleteExpansion(id)
    this.appVersions.clear()
    this.nodesByApp.clear()
    this.childrenByApp.clear()
    this.visibleNodesByApp.clear()
    this.expandedNodesByApp.clear()
    this.pendingChildren.clear()
    this.pendingParents = new WeakMap()
    this.removedUnloaded = new WeakSet()
  }

  private componentPath(appId: AppId, componentId: ComponentId): ComponentRecord[] {
    const path: ComponentRecord[] = []
    const seen = new Set<ComponentId>()
    let record = this.registry.getComponent(componentId, appId)
    while (record && !seen.has(record.id)) {
      seen.add(record.id)
      path.push(record)
      record = record.parentId ? this.registry.getComponent(record.parentId, appId) : undefined
    }
    return path.reverse()
  }

  revealPath(appId: AppId, componentId: ComponentId): ComponentSnapshot[] {
    const path = this.componentPath(appId, componentId)
    if (path.length) this.visitorRequests.delete(appId)
    return path.map((entry) => {
      this.upsert(entry, false)
      const children = this.registry.getComponentChildren(entry)
      this.pendingChildren.set(entry.id, this.collectPendingChildren(appId, entry.id, children))
      this.getVisibleNodes(appId).add(entry.id)
      return this.toSnapshot(entry)
    })
  }

  getVersion(appId: AppId): number {
    return this.appVersions.get(appId) ?? 0
  }

  isVisible(appId: AppId, componentId: ComponentId): boolean {
    return this.visibleNodesByApp.get(appId)?.has(componentId) === true
  }

  /** Whether a removed component without a record still counts toward a visible parent. */
  isPendingChild(instance: InstanceRef, appId?: AppId, parent?: InstanceRef): boolean {
    if (this.pendingParents.has(instance)) return true
    return !!appId && !!this.resolveCollapsedParentId(appId, parent, instance)
  }

  private resolveCollapsedParentId(
    appId: AppId,
    parent: InstanceRef | undefined,
    instance: InstanceRef | undefined,
  ): ComponentId | undefined {
    const parentInstance =
      parent ??
      (instance && typeof instance === 'object'
        ? ((instance as { parent?: InstanceRef | null }).parent ?? undefined)
        : undefined)
    if (!parentInstance) return
    const parentId = this.registry.getComponentId(parentInstance)
    if (!parentId) return
    if (!this.isVisible(appId, parentId) || this.getExpandedNodes(appId).has(parentId)) return
    return parentId
  }

  /** Whether a component added under this parent is inserted into the tree right away. */
  isTrackingChildrenOf(appId: AppId, parentId: ComponentId): boolean {
    return (
      this.budget.autoTrack &&
      this.isVisible(appId, parentId) &&
      this.getExpandedNodes(appId).has(parentId)
    )
  }

  /**
   * Counts a child added under a visible, collapsed parent without reading its metadata.
   * The child is read from the live instance when the parent expands.
   */
  addPendingChild(
    appId: AppId,
    parentId: ComponentId,
    instance: InstanceRef,
  ): ComponentTreePatchBatch | undefined {
    if (!this.isVisible(appId, parentId)) return
    let pending = this.pendingChildren.get(parentId)
    if (!pending) {
      // Earlier children can be missing from both sets, for example when they mounted
      // before their parent was recorded. Seed from the live instance once.
      const parent = this.registry.getComponent(parentId, appId)
      if (!parent) return
      pending = this.collectPendingChildren(
        appId,
        parentId,
        this.registry.getComponentChildren(parent),
      )
      this.pendingChildren.set(parentId, pending)
    }
    pending.instances.add(instance)
    this.pendingParents.set(instance, parentId)
    const patch = this.createChildCountPatch(appId, parentId)
    return patch && this.commit(appId, [patch])
  }

  touch(record: ComponentRecord): ComponentTreePatchBatch | undefined {
    // A duration measurement is not a render. Keep the published visitor fields
    // until the component's own debounced update replaces them.
    if (!this.includePerfMetrics) return
    const { appId, id, lastMountMs, lastUpdateMs } = record
    const previous = this.nodesByApp.get(appId)?.get(id)
    if (previous && this.isVisible(appId, id)) {
      const next = { ...previous, lastMountMs, lastUpdateMs }
      const changes = diffComponentSnapshot(previous, next)
      if (!changes) return
      this.getNodes(appId).set(id, next)
      return this.commit(appId, [{ op: 'update', id, changes }])
    }
    const patches = this.upsert(record).filter((patch) => this.isPatchVisible(appId, patch))
    return this.commit(appId, patches)
  }

  removeApp(appId: AppId): void {
    this.visitorRequests.delete(appId)
    this.updateVisits.delete(appId)
    this.clearPendingChildren(appId)
    for (const [id, expansion] of this.expansions) {
      if (expansion.parent.appId === appId) this.deleteExpansion(id)
    }
    this.nodesByApp.delete(appId)
    this.childrenByApp.delete(appId)
    this.appVersions.delete(appId)
    this.visibleNodesByApp.delete(appId)
    this.expandedNodesByApp.delete(appId)
  }

  // Keyed reorders patch the parent only; its children keep stale `domOrder`.
  private refreshChildOrder(parent: ComponentRecord): ComponentTreePatch[] {
    if (!this.getExpandedNodes(parent.appId).has(parent.id)) return []
    const nodes = this.getNodes(parent.appId)
    const ids = [...(this.getChildren(parent.appId).get(parent.id) ?? [])]
    const refreshed =
      parent.isFragment &&
      isVaporInstance(parent.instance) &&
      ids.some((id) => nodes.get(id)?.renderKey === undefined) &&
      this.registry.refreshVaporChildRenderKeys(parent)
    if (!refreshed && ids.length < 2) return []

    const sort = () => [...ids].sort((a, b) => compareComponentOrder(nodes.get(a), nodes.get(b)))
    let before: ComponentId[] | undefined
    const patches: ComponentTreePatch[] = []
    const cache = new ComponentDomOrderCache()
    for (const id of ids) {
      const child = this.registry.getComponent(id, parent.appId)
      const node = nodes.get(id)
      if (!child || !node) continue
      this.registry.refreshDomOrder(child, cache)
      // A parent's render only moves its children. Their other fields change through
      // their own events, so compare position only instead of rebuilding each snapshot.
      const moved = !isEqualNumberLists(node.domOrder, child.domOrder)
      if (!moved && node.renderKey === child.renderKey) continue
      const changes: Partial<ComponentSnapshot> = {}
      if (moved) {
        // Capture the original order just before the first position changes.
        // Render keys alone do not affect compareComponentOrder.
        before ??= sort()
        changes.domOrder = child.domOrder
      }
      if (node.renderKey !== child.renderKey) changes.renderKey = child.renderKey
      nodes.set(id, { ...node, ...changes })
      patches.push({ op: 'update', id, changes })
    }
    if (!before) return patches
    const after = sort()
    if (after.some((id, index) => id !== before[index])) {
      patches.push({ op: 'reorder', parentId: parent.id, children: after })
    }
    return patches
  }

  private upsert(
    record: ComponentRecord,
    updateParentCounts = true,
    edits?: VisitorEdits,
  ): ComponentTreePatch[] {
    if (record.hidden) return this.remove(record)

    const snapshot = this.toSnapshot(record)
    if (edits) {
      const { changes, nativeTags } = edits
      Object.assign(snapshot, changes)
      if ('tags' in changes && !isEqualTags(nativeTags, record.tags))
        snapshot.tags = mergeVisitorTags(nativeTags, changes.tags, record.tags)
    }
    const nodes = this.getNodes(record.appId)
    const previous = nodes.get(record.id)
    const touchedParents = new Set<ComponentId>()
    const pendingParent = this.removePendingChild(record.instance)
    if (pendingParent) touchedParents.add(pendingParent)

    if (previous?.parentId) touchedParents.add(previous.parentId)
    if (snapshot.parentId) touchedParents.add(snapshot.parentId)

    nodes.set(record.id, snapshot)
    if (!previous || previous.parentId !== snapshot.parentId) {
      if (previous) this.removeChild(record.appId, record.id, previous.parentId)
      this.addChild(record.appId, record.id, snapshot.parentId)
    }

    const patches: ComponentTreePatch[] = []

    if (!previous) {
      patches.push({
        op: 'insert',
        parentId: snapshot.parentId,
        node: snapshot,
      })
    } else {
      const changes = diffComponentSnapshot(previous, snapshot)
      if (changes) {
        // JSON drops undefined, so explicitly clear the panel's last tag.
        if ('tags' in changes && !changes.tags) changes.tags = []
        patches.push({ op: 'update', id: record.id, changes })
      }
    }

    for (const parentId of updateParentCounts ? touchedParents : []) {
      const patch = this.createChildCountPatch(record.appId, parentId)
      if (patch) patches.push(patch)
    }

    return patches
  }

  private remove(record: ComponentRecord): ComponentTreePatch[] {
    const nodes = this.getNodes(record.appId)
    const previous = nodes.get(record.id)
    if (!previous) return []

    const patches: ComponentTreePatch[] = []
    const children = this.getChildren(record.appId)
    const queue = [record.id]

    for (let i = 0; i < queue.length; i++) {
      const childIds = children.get(queue[i]!)
      if (!childIds) continue
      for (const childId of childIds) queue.push(childId)
    }

    for (const id of queue.reverse()) {
      this.pendingChildren.delete(id)
      nodes.delete(id)
      children.delete(id)
      patches.push({ op: 'remove', id })
    }

    this.removeChild(record.appId, record.id, previous.parentId)
    const parentPatch = this.createChildCountPatch(record.appId, previous.parentId)
    if (parentPatch) patches.push(parentPatch)
    return patches
  }

  private commit(appId: AppId, patches: ComponentTreePatch[]): ComponentTreePatchBatch | undefined {
    if (!patches.length) return

    const version = (this.appVersions.get(appId) ?? 0) + 1
    this.appVersions.set(appId, version)

    return { appId, version, patches }
  }

  private readOrderedNodes(appId: AppId, listed: Set<ComponentId>): ComponentSnapshot[] {
    const nodes = this.getNodes(appId)
    const children = this.getChildren(appId)
    const ordered: ComponentSnapshot[] = []
    const visit = (parentId: ComponentId | undefined) => {
      const childIds = [...(children.get(parentId) ?? [])].sort((a, b) =>
        compareComponentOrder(nodes.get(a), nodes.get(b)),
      )
      for (const id of childIds) {
        if (!listed.has(id)) continue
        const node = nodes.get(id)
        if (!node) continue
        ordered.push(node)
        visit(id)
      }
    }

    visit(undefined)

    // Normally every listed node is reachable. Only index the result for detached nodes.
    if (ordered.length === listed.size) return ordered
    const visited = new Set(ordered)
    for (const id of listed) {
      const node = nodes.get(id)
      if (node && !visited.has(node)) ordered.push(node)
    }

    return ordered
  }

  private toSnapshot(record: ComponentRecord, countChildren = true): ComponentSnapshot {
    const snapshot = countChildren
      ? this.registry.toComponentSnapshot(record)
      : createComponentSnapshot(record)
    if (!this.includePerfMetrics) return snapshot
    if (record.lastMountMs != null) snapshot.lastMountMs = record.lastMountMs
    if (record.lastUpdateMs != null) snapshot.lastUpdateMs = record.lastUpdateMs
    return snapshot
  }

  private addChild(
    appId: AppId,
    componentId: ComponentId,
    parentId: ComponentId | undefined,
  ): void {
    const children = this.getChildren(appId)
    const siblings = children.get(parentId) ?? new Set<ComponentId>()
    siblings.add(componentId)
    children.set(parentId, siblings)
  }

  private removeChild(
    appId: AppId,
    componentId: ComponentId,
    parentId: ComponentId | undefined,
  ): void {
    this.getChildren(appId).get(parentId)?.delete(componentId)
  }

  private createChildCountPatch(
    appId: AppId,
    parentId: ComponentId | undefined,
  ): ComponentTreePatch | undefined {
    if (!parentId) return

    const parent = this.getNodes(appId).get(parentId)
    if (!parent) return

    const childCount =
      (this.getChildren(appId).get(parentId)?.size ?? 0) +
      (this.pendingChildren.get(parentId)?.instances.size ?? 0)
    if (parent.childCount === childCount) return

    parent.childCount = childCount
    return { op: 'update', id: parentId, changes: { childCount } }
  }

  private removePendingChild(instance: InstanceRef): ComponentId | undefined {
    const parentId = this.pendingParents.get(instance)
    this.pendingParents.delete(instance)
    if (!parentId) return
    const pending = this.pendingChildren.get(parentId)
    if (!pending?.instances.delete(instance)) return
    if (!pending.instances.size) this.pendingChildren.delete(parentId)
    return parentId
  }

  private clearPendingChildren(appId: AppId): void {
    for (const [id, pending] of this.pendingChildren) {
      if (pending.appId === appId) this.pendingChildren.delete(id)
    }
  }

  private getNodes(appId: AppId): Map<ComponentId, ComponentSnapshot> {
    const nodes = this.nodesByApp.get(appId) ?? new Map<ComponentId, ComponentSnapshot>()
    this.nodesByApp.set(appId, nodes)
    return nodes
  }

  private getChildren(appId: AppId): Map<ComponentId | undefined, Set<ComponentId>> {
    const children =
      this.childrenByApp.get(appId) ?? new Map<ComponentId | undefined, Set<ComponentId>>()
    this.childrenByApp.set(appId, children)
    return children
  }

  private getVisibleNodes(appId: AppId): Set<ComponentId> {
    const visible = this.visibleNodesByApp.get(appId) ?? new Set<ComponentId>()
    this.visibleNodesByApp.set(appId, visible)
    return visible
  }

  private getExpandedNodes(appId: AppId): Set<ComponentId> {
    const expanded = this.expandedNodesByApp.get(appId) ?? new Set<ComponentId>()
    this.expandedNodesByApp.set(appId, expanded)
    return expanded
  }

  private isPatchVisible(
    appId: AppId,
    patch: ComponentTreePatch,
    removingId?: ComponentId,
  ): boolean {
    const visible = this.getVisibleNodes(appId)
    switch (patch.op) {
      case 'insert':
        return visible.has(patch.node.id)
      case 'remove':
        return patch.id === removingId || visible.has(patch.id)
      case 'update':
        return visible.has(patch.id)
      case 'reorder':
        return visible.has(patch.parentId)
    }
  }

  private pruneToVisible(appId: AppId): void {
    const visible = this.getVisibleNodes(appId)
    const nodes = this.getNodes(appId)
    for (const id of nodes.keys()) {
      if (!visible.has(id)) nodes.delete(id)
    }

    const children = this.getChildren(appId)
    children.clear()
    for (const node of nodes.values()) this.addChild(appId, node.id, node.parentId)
  }
}

function copyVisitorNode(raw: ComponentSnapshot): ComponentSnapshot {
  return {
    ...raw,
    tags: raw.tags?.map((tag) => ({ ...tag })),
    domOrder: raw.domOrder?.slice(),
  }
}

function diffComponentSnapshot(
  previous: ComponentSnapshot,
  next: ComponentSnapshot,
): Partial<ComponentSnapshot> | undefined {
  const changes: Partial<ComponentSnapshot> = {}

  if (previous.parentId !== next.parentId) changes.parentId = next.parentId
  if (previous.name !== next.name) changes.name = next.name
  if (previous.file !== next.file) changes.file = next.file
  if (previous.renderKey !== next.renderKey) changes.renderKey = next.renderKey
  if (previous.inactive !== next.inactive) changes.inactive = next.inactive
  if (previous.isFragment !== next.isFragment) changes.isFragment = next.isFragment
  if (!isEqualTags(previous.tags, next.tags)) changes.tags = next.tags
  if (!isEqualNumberLists(previous.domOrder, next.domOrder)) changes.domOrder = next.domOrder
  if (previous.consoleId !== next.consoleId) changes.consoleId = next.consoleId
  if (previous.autoOpen !== next.autoOpen) changes.autoOpen = next.autoOpen
  if (previous.updatedAt !== next.updatedAt) changes.updatedAt = next.updatedAt
  if (previous.lastMountMs !== next.lastMountMs) changes.lastMountMs = next.lastMountMs
  if (previous.lastUpdateMs !== next.lastUpdateMs) changes.lastUpdateMs = next.lastUpdateMs
  if (previous.childCount !== next.childCount) changes.childCount = next.childCount

  return Object.keys(changes).length ? changes : undefined
}

function compareComponentOrder(
  previous: ComponentSnapshot | undefined,
  next: ComponentSnapshot | undefined,
): number {
  if (!previous || !next) return 0
  if (previous.inactive && !next.inactive) return 1
  if (!previous.inactive && next.inactive) return -1

  const domOrder = compareIndexLists(previous.domOrder ?? [], next.domOrder ?? [])
  return domOrder === 0 ? previous.id.localeCompare(next.id) : domOrder
}

function compareIndexLists(previous: number[], next: number[]): number {
  const length = Math.min(previous.length, next.length)
  for (let i = 0; i < length; i++) {
    if (previous[i] !== next[i]) return previous[i]! - next[i]!
  }
  return 0
}

// Retain only the visitor's additions and removals across a native tag change.
function mergeVisitorTags(
  previous: ComponentSnapshot['tags'] = [],
  visited: ComponentSnapshot['tags'] = [],
  current: ComponentSnapshot['tags'] = [],
) {
  const added = visited.slice()
  const retained = current.slice()
  for (const tag of previous) {
    const index = added.findIndex((item) => isEqualTags([item], [tag]))
    if (index >= 0) added.splice(index, 1)
    else {
      const removed = retained.findIndex((item) => isEqualTags([item], [tag]))
      if (removed >= 0) retained.splice(removed, 1)
    }
  }
  return retained.concat(added)
}

function isEqualTags(
  previous: ComponentRecord['tags'] | undefined,
  next: ComponentRecord['tags'] | undefined,
): boolean {
  if (!previous?.length && !next?.length) return true
  return JSON.stringify(previous ?? []) === JSON.stringify(next ?? [])
}

function isEqualNumberLists(previous: number[] | undefined, next: number[] | undefined): boolean {
  if (previous === next) return true
  if (!previous?.length || !next?.length) return !previous?.length && !next?.length
  if (previous.length !== next.length) return false
  for (let i = 0; i < previous.length; i++) {
    if (previous[i] !== next[i]) return false
  }
  return true
}
