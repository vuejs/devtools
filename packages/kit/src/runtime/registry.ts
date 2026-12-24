import { createComponentSnapshot } from './component-snapshot'
import { getFirstInspectableRootNode, getRootNodesFromInstance } from './component-inspector'
import type {
  AppSnapshot,
  ComponentTreeNodeTag,
  ComponentTreeNodeSnapshot,
} from '../protocol/messages'
import {
  isForBlock,
  isForFragment,
  isInteropFragment,
  isTeleportFragment,
  isVaporApp,
  isVaporFragment,
  isVaporInstance,
} from './vapor'
import type { AppId, AppRef, ComponentId, InstanceRef, RuntimeEvent, VueTypeMap } from './types'

export interface ComponentRecord {
  id: ComponentId
  uid?: number | string
  appId: AppId
  instance: InstanceRef
  parentId?: ComponentId
  name: string
  file?: string
  renderKey?: string | number
  inactive?: boolean
  isFragment?: boolean
  hidden?: boolean
  tags?: ComponentTreeNodeTag[]
  // Tags from the parent's tree walk (teleport, suspense branch). Hook updates
  // carry no walk context, so they reuse these.
  walkTags?: ComponentTreeNodeTag[]
  domOrder?: number[]
  consoleId?: number
  autoOpen?: boolean
  lastMountMs?: number
  lastUpdateMs?: number
  updatedAt: number
}

export interface RefreshComponentTreeOptions {
  maxDepth?: number
  rootComponentId?: ComponentId
  time?: number
  continueAfter?: (record: ComponentRecord, depth: number) => boolean
  /** Optional early-pruning hook called before walking a node's children. Returning false aborts the walk. */
  shouldWalkChildren?: (
    parent: ComponentRecord,
    children: WalkedComponentChild[],
    childDepth: number,
  ) => boolean
}

export interface AppRecord {
  id: AppId
  name: string
  version?: string
  app: AppRef
  vueTypes?: VueTypeMap
  rootInstance?: InstanceRef
  vapor?: boolean
  components: Map<ComponentId, ComponentRecord>
  createdAt: number
  updatedAt: number
}

export type { AppSnapshot, ComponentTreeNodeTag } from '../protocol/messages'
export type ComponentSnapshot = ComponentTreeNodeSnapshot

interface ComponentRecordOverrides {
  isDetached?: boolean
  // Vapor `v-for` keys live on the enclosing `ForBlock`, not on the instance.
  renderKey?: unknown
  inactive?: boolean
  tags?: ComponentTreeNodeTag[]
  domOrder?: number[]
  /** Skip DOM-order traversal when updating an already-positioned component. */
  reuseDomOrder?: boolean
  consoleId?: number
  autoOpen?: boolean
}

export interface WalkedComponentChild {
  instance: InstanceRef
  tags?: ComponentTreeNodeTag[]
  inactive?: boolean
  renderKey?: unknown
}

// Cross-task caches must observe child-list mutations, including equal-length
// reorders. Synchronous traversals can use the cheaper unobserved cache.
export class ComponentDomOrderCache {
  private parents = new WeakMap<Element, { indices: Map<Node, number>; validPrefix: number }>()
  private observer?: MutationObserver
  private parentRoots?: WeakMap<InstanceRef, Set<Element>>

  // Hydrated Fragments, Teleports and Vapor lists can expose many roots. Resolve
  // those roots once per synchronous walk, never across pages or hook calls.
  getParentRoots(parent: InstanceRef): Set<Element> {
    const roots = (this.parentRoots ??= new WeakMap())
    let elements = roots.get(parent)
    if (!elements) {
      elements = new Set(getRootNodesFromInstance(parent).map(toElement).filter(isElement))
      roots.set(parent, elements)
    }
    return elements
  }

  constructor(observe = false) {
    if (observe && typeof MutationObserver !== 'undefined') {
      this.observer = new MutationObserver((records) => this.invalidate(records))
    }
  }

  private invalidate(records: MutationRecord[]): void {
    for (const record of records) {
      const cached = this.parents.get(record.target as Element)
      if (!cached) continue
      const previous = record.previousSibling
      const index = previous ? cached.indices.get(previous) : -1
      // Everything before the mutation remains in the same position. Unknown
      // anchors conservatively invalidate the whole prefix (e.g. batched moves).
      cached.validPrefix = Math.min(cached.validPrefix, index === undefined ? 0 : index + 1)
      for (const removed of record.removedNodes) cached.indices.delete(removed)
    }
  }

  preparePage(): void {
    this.parentRoots = undefined
    if (this.observer) this.invalidate(this.observer.takeRecords())
    else this.parents = new WeakMap()
  }

  dispose(): void {
    this.parentRoots = undefined
    this.observer?.disconnect()
    this.parents = new WeakMap()
  }

  indexOf(parent: Element, node: Node): number {
    let cached = this.parents.get(parent)
    if (!cached) {
      const indices = new Map<Node, number>()
      // A wide, observed walk can fill this index incrementally as it advances.
      cached = { indices, validPrefix: 0 }
      this.parents.set(parent, cached)
      this.observer?.observe(parent, { childList: true })
    }
    const index = cached.indices.get(node)
    if (!this.observer && index !== undefined) return index
    if (index !== undefined && index < cached.validPrefix) {
      if (parent.childNodes[index] === node) return index
      cached.validPrefix = index
    }

    // Rebuild only as far as this lookup needs. A burst of insertions at one
    // anchor no longer rescans all the untouched siblings after that anchor.
    const children = parent.childNodes
    while (cached.validPrefix < children.length) {
      const index = cached.validPrefix++
      const child = children[index]!
      cached.indices.set(child, index)
      if (child === node) return index
    }
    return -1
  }
}

export class RuntimeRegistry {
  private appIdSeed = 0
  private appByRef = new WeakMap<AppRef, AppRecord>()
  private apps = new Map<AppId, AppRecord>()
  private snapshotChildren?: Map<InstanceRef, WalkedComponentChild[]>
  private componentIds = new WeakMap<InstanceRef, ComponentId>()
  private retiredApps = new WeakSet<AppRef>()
  // Children reported by `component:added` under a Vapor parent. A Vapor block only
  // holds child instances that are block roots; children inserted into an element
  // (`<div><Child /></div>`) are not reachable from the parent at all. Filled by the
  // hook (`trackVaporChild`), including events that arrive before `app:init`.
  private vaporChildren = new WeakMap<InstanceRef, Set<InstanceRef>>()
  private eventDomOrder?: ComponentDomOrderCache

  private getEventDomOrder(): ComponentDomOrderCache {
    if (!this.eventDomOrder) {
      const cache = new ComponentDomOrderCache(true)
      this.eventDomOrder = cache
      queueMicrotask(() => {
        cache.dispose()
        if (this.eventDomOrder === cache) this.eventDomOrder = undefined
      })
    }
    this.eventDomOrder.preparePage()
    return this.eventDomOrder
  }

  apply(event: RuntimeEvent): AppRecord | ComponentRecord | undefined {
    switch (event.type) {
      case 'app:init':
        return this.addApp(event.app, event.version, event.vueTypes, event.time)
      case 'app:unmount':
        return this.removeApp(event.app)
      case 'component:add':
        return this.ensureComponent(
          event.appId,
          event.instance,
          event.parent,
          event.time,
          undefined,
          getVaporTeleportChildren(event.parent)?.find(
            (child) => child.instance === event.instance,
          ),
        )
      case 'component:update':
        return this.ensureComponent(
          event.appId,
          event.instance,
          event.parent,
          event.time,
          undefined,
          {
            reuseDomOrder: true,
          },
        )
      case 'component:remove':
        return this.removeComponent(event.appId, event.instanceId, event.instance)
    }
  }

  addApp(app: AppRef, version: string, vueTypes: VueTypeMap, time: number): AppRecord {
    this.retiredApps.delete(app)
    const existing = this.appByRef.get(app)
    if (existing) {
      existing.version = version
      existing.vueTypes = vueTypes
      existing.updatedAt = time
      return existing
    }

    const id =
      readStringProperty(app, '__VUE_DEVTOOLS_APP_RECORD_ID__') ?? createAppId(this.appIdSeed++)
    const rootInstance =
      readObjectProperty(app, '_instance') ??
      readNestedObjectProperty(app, ['_container', '_vnode', 'component'])
    const record: AppRecord = {
      id,
      name: readAppName(app) ?? `App ${id}`,
      version,
      app,
      vueTypes,
      rootInstance,
      vapor: isVaporApp(app) || undefined,
      components: new Map(),
      createdAt: time,
      updatedAt: time,
    }

    this.appByRef.set(app, record)
    this.apps.set(id, record)

    if (rootInstance) this.ensureComponent(id, rootInstance, undefined, time, 'root')

    return record
  }

  removeApp(app: AppRef): AppRecord | undefined {
    this.retiredApps.add(app)
    const record = this.appByRef.get(app)
    if (!record) return

    this.appByRef.delete(app)
    this.apps.delete(record.id)
    return record
  }

  isAppRetired(app: AppRef): boolean {
    return this.retiredApps.has(app)
  }

  ensureComponent(
    appId: AppId,
    instance: InstanceRef,
    parent: InstanceRef | undefined,
    time: number,
    forcedUid?: string,
    overrides: ComponentRecordOverrides = {},
    domOrderCache?: ComponentDomOrderCache,
  ): ComponentRecord | undefined {
    // A debounced update may arrive after Vue has already unmounted the instance.
    if (isBeingDestroyed(instance)) return
    const app = this.apps.get(appId)
    if (!app) return

    const parentId = parent ? this.getComponentId(parent) : undefined
    const id =
      this.getComponentId(instance) ??
      createComponentId(appId, forcedUid ?? readUid(instance) ?? app.components.size)
    if (!overrides.isDetached) this.componentIds.set(instance, id)

    const existing = app.components.get(id)
    // A superseded walk may finish for its caller but must not rewind live records.
    if (overrides.isDetached && existing) return existing

    // Ordinary `component:update` renders do not move the component among its siblings;
    // keyed reorders and conditional branch swaps update the parent, whose
    // `refreshChildOrder` refreshes children with a shared cache. Recompute only when
    // the previous position was a placeholder (`[-1]`) or missing.
    const canReuseDomOrder =
      overrides.reuseDomOrder === true &&
      existing?.domOrder != null &&
      existing.domOrder[0] !== -1 &&
      existing.parentId === parentId
    const domOrder =
      overrides.domOrder ??
      (canReuseDomOrder
        ? existing.domOrder
        : readComponentDomOrder(instance, domOrderCache ?? this.getEventDomOrder()))

    if (existing) {
      existing.parentId = parentId
      existing.name = readComponentName(instance)
      existing.file = readComponentFile(instance)
      existing.renderKey =
        readComponentRenderKey(instance, overrides.renderKey) ??
        (isVaporInstance(instance) ? existing.renderKey : undefined)
      existing.inactive = overrides.inactive ?? isComponentInactive(instance)
      existing.isFragment = isFragmentComponent(instance, app)
      existing.hidden = isComponentHidden(instance)
      if (overrides.tags) existing.walkTags = overrides.tags
      existing.tags = readComponentTags(instance, app, existing.walkTags)
      existing.domOrder = domOrder
      existing.consoleId = overrides.consoleId
      existing.autoOpen = overrides.autoOpen
      existing.updatedAt = time
      return existing
    }

    const record: ComponentRecord = {
      id,
      appId,
      uid: readUid(instance),
      instance,
      parentId,
      name: readComponentName(instance),
      file: readComponentFile(instance),
      renderKey: readComponentRenderKey(instance, overrides.renderKey),
      inactive: overrides.inactive ?? isComponentInactive(instance),
      isFragment: isFragmentComponent(instance, app),
      hidden: isComponentHidden(instance),
      tags: readComponentTags(instance, app, overrides.tags),
      walkTags: overrides.tags,
      domOrder,
      consoleId: overrides.consoleId,
      autoOpen: overrides.autoOpen,
      updatedAt: time,
    }

    if (!overrides.isDetached) app.components.set(id, record)
    return record
  }

  refreshComponentTree(appId: AppId, options: RefreshComponentTreeOptions = {}): ComponentRecord[] {
    const app = this.apps.get(appId)
    if (!app?.rootInstance) return []

    const rootRecord = options.rootComponentId
      ? app.components.get(options.rootComponentId)
      : undefined
    const rootInstance = rootRecord?.instance ?? app.rootInstance
    const rootParent = rootRecord?.parentId
      ? app.components.get(rootRecord.parentId)?.instance
      : undefined
    const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? Number.POSITIVE_INFINITY))
    const time = options.time ?? Date.now()

    const seen = new Set<InstanceRef>()
    const records: ComponentRecord[] = []
    const domOrder = new ComponentDomOrderCache()
    let stopped = false

    const walk = (
      instance: InstanceRef,
      parent: InstanceRef | undefined,
      depth: number,
      overrides: ComponentRecordOverrides = {},
    ) => {
      if (stopped || seen.has(instance) || isBeingDestroyed(instance)) return
      seen.add(instance)

      const record = this.ensureComponent(app.id, instance, parent, time, undefined, {
        ...overrides,
        domOrder: overrides.domOrder ?? readComponentDomOrder(instance, domOrder),
      })
      if (!record || record.hidden) return
      records.push(record)
      if (options.continueAfter?.(record, depth) === false) {
        stopped = true
        return
      }
      if (depth >= maxDepth) return

      const children = this.getInstanceChildren(instance)
      if (children.length && options.shouldWalkChildren?.(record, children, depth + 1) === false) {
        stopped = true
        return
      }

      for (const child of children) {
        if (stopped) break
        walk(child.instance, instance, depth + 1, {
          inactive: overrides.inactive || child.inactive,
          tags: child.tags,
          renderKey: child.renderKey,
        })
      }

      if (isKeepAlive(instance)) {
        const activeChildren = new Set(children.map((child) => child.instance))
        for (const cached of getKeepAliveCachedInstances(instance)) {
          if (!activeChildren.has(cached)) walk(cached, instance, depth + 1, { inactive: true })
        }
      }
    }

    walk(rootInstance, rootParent, 0)
    return records
  }

  /**
   * Lists the app's mounted component instances by walking the live tree, without
   * recording them. Components outside the expanded DevTools tree have no record.
   * Besides the root, the walk starts from recorded components without a parent, such
   * as ones mounted with `render(vnode, el)` in the app's context (modals, toasts).
   */
  listComponentInstances(appId: AppId): InstanceRef[] {
    const app = this.apps.get(appId)
    if (!app) return []
    const roots: InstanceRef[] = app.rootInstance ? [app.rootInstance] : []
    for (const record of app.components.values())
      if (!record.parentId && record.instance !== app.rootInstance) roots.push(record.instance)
    const seen = new Set<InstanceRef>()
    const stack = roots.reverse()
    const instances: InstanceRef[] = []
    while (stack.length) {
      const instance = stack.pop()!
      if (seen.has(instance) || isBeingDestroyed(instance)) continue
      seen.add(instance)
      instances.push(instance)
      const children = this.getInstanceChildren(instance).map((child) => child.instance)
      if (isKeepAlive(instance))
        for (const cached of getKeepAliveCachedInstances(instance))
          if (!children.includes(cached)) children.push(cached)
      // Reversed so the walk visits children in render order.
      for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]!)
    }
    return instances
  }

  removeComponent(
    appId: AppId,
    componentId?: ComponentId,
    instance?: InstanceRef,
  ): ComponentRecord | undefined {
    const app = this.apps.get(appId)
    if (!app) return

    const id = componentId ?? (instance ? this.getComponentId(instance) : undefined)
    if (!id) return

    const record = app.components.get(id)
    if (!record) return

    app.components.delete(id)
    return record
  }

  // Block-walked children first (they carry tags and render keys), then any
  // reported child the block does not reach. A deactivated kept-alive child is left
  // to the KeepAlive cache walk; only its own flag is checked, so descendants of a
  // cached component stay in the tree.
  // Only share walks during synchronous tree construction. A later request or
  // plugin hook must see the live children, even if no update event was sent.
  withSnapshotChildren<T>(read: () => T): T {
    const previous = this.snapshotChildren
    this.snapshotChildren = new Map()
    try {
      return read()
    } finally {
      this.snapshotChildren = previous
    }
  }

  getInstanceChildren(instance: InstanceRef): WalkedComponentChild[] {
    const cache = this.snapshotChildren
    const cached = cache?.get(instance)
    if (cached) return cached
    const children = this.readInstanceChildren(instance)
    if (children.length) cache?.set(instance, children)
    return children
  }

  private readInstanceChildren(instance: InstanceRef): WalkedComponentChild[] {
    const children = getInternalInstanceChildren(instance)
    const tracked = isVaporInstance(instance) ? this.vaporChildren.get(instance) : undefined
    if (!tracked?.size) return children

    const walked = new Set(children.map((child) => child.instance))
    // An element block hides its nested teleports. Vue rc.15+ also exposes
    // those fragments on the owner, so hook-tracked children can recover their tags.
    let teleportChildrenByInstance: Map<InstanceRef, WalkedComponentChild> | undefined
    for (const child of getVaporTeleportChildren(instance) ?? []) {
      teleportChildrenByInstance ??= new Map()
      teleportChildrenByInstance.set(child.instance, child)
    }
    for (const child of tracked) {
      if (walked.has(child) || isBeingDestroyed(child) || isComponentHidden(child)) continue
      if (readBooleanProperty(child, 'isDeactivated') === true) continue
      children.push(teleportChildrenByInstance?.get(child) ?? { instance: child })
    }
    return children
  }

  trackVaporChild(instance: InstanceRef): void {
    const parent = readObjectProperty(instance, 'parent')
    if (!parent || !isVaporInstance(parent)) return
    const children = this.vaporChildren.get(parent) ?? new Set<InstanceRef>()
    children.add(instance)
    this.vaporChildren.set(parent, children)
  }

  untrackVaporChild(instance: InstanceRef): void {
    const parent = readObjectProperty(instance, 'parent')
    if (parent) this.vaporChildren.get(parent)?.delete(instance)
  }

  getApp(appId: AppId): AppRecord | undefined {
    return this.apps.get(appId)
  }

  getAppByRef(app: AppRef): AppRecord | undefined {
    return this.appByRef.get(app)
  }

  listApps(): AppRecord[] {
    return [...this.apps.values()]
  }

  resetComponentTracking(): void {
    this.componentIds = new WeakMap<InstanceRef, ComponentId>()
    for (const app of this.apps.values()) {
      app.components.clear()
      if (app.rootInstance)
        this.ensureComponent(app.id, app.rootInstance, undefined, Date.now(), 'root')
    }
  }

  getComponentId(instance: InstanceRef): ComponentId | undefined {
    return this.componentIds.get(instance)
  }

  getComponent(componentId: ComponentId, appId?: AppId): ComponentRecord | undefined {
    if (appId) return this.apps.get(appId)?.components.get(componentId)

    for (const app of this.apps.values()) {
      const record = app.components.get(componentId)
      if (record) return record
    }
  }

  /**
   * Returns the instance's record, creating it and any unrecorded ancestors below the
   * nearest recorded one. Components added in collapsed subtrees have no record.
   */
  ensureComponentFromInstance(instance: InstanceRef): ComponentRecord | undefined {
    const missing: InstanceRef[] = []
    const visited = new Set<InstanceRef>()
    let current: InstanceRef | undefined = instance
    while (current && !visited.has(current)) {
      visited.add(current)
      const componentId = this.getComponentId(current)
      let record = componentId ? this.getComponent(componentId) : undefined
      if (record) {
        const time = Date.now()
        for (const child of missing.reverse()) {
          record = this.ensureComponent(record.appId, child, record.instance, time)
          if (!record) return
        }
        return record
      }
      missing.push(current)
      current = readObjectProperty(current, 'parent')
    }
  }

  getComponentDepth(record: ComponentRecord): number {
    const app = this.apps.get(record.appId)
    if (!app) return 0

    let depth = 0
    let parentId = record.parentId
    const seen = new Set<ComponentId>()
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId)
      depth += 1
      parentId = app.components.get(parentId)?.parentId
    }
    return depth
  }

  getComponentChildCount(
    record: ComponentRecord,
    children = this.getComponentChildren(record),
  ): number {
    if (children.length < 2) return children.length
    const childInstances = new Set<InstanceRef>()
    for (const child of children) childInstances.add(child.instance)
    return childInstances.size
  }

  getComponentChildren(record: ComponentRecord): WalkedComponentChild[] {
    return this.getLiveInstanceChildren(record.instance)
  }

  getLiveInstanceChildren(instance: InstanceRef): WalkedComponentChild[] {
    const children = this.getInstanceChildren(instance)
    if (isKeepAlive(instance)) {
      const all = children.slice()
      const active = new Set(children.map((child) => child.instance))
      for (const cached of getKeepAliveCachedInstances(instance)) {
        if (active.has(cached) || isBeingDestroyed(cached) || isComponentHidden(cached)) continue
        active.add(cached)
        all.push({ instance: cached, inactive: true })
      }
      return all
    }
    return children
  }

  isInstanceInspectable(instance: InstanceRef): boolean {
    return !isBeingDestroyed(instance) && !isComponentHidden(instance)
  }

  isInstanceHidden(instance: InstanceRef): boolean {
    return isComponentHidden(instance)
  }

  readInstanceNameAndFile(instance: InstanceRef): { name: string; file?: string } {
    return {
      name: readComponentName(instance),
      file: readComponentFile(instance),
    }
  }

  readLightweightSnapshot(
    app: AppRecord,
    instance: InstanceRef,
    parentId: ComponentId | undefined,
    overrides: { inactive?: boolean; tags?: ComponentTreeNodeTag[]; renderKey?: unknown } = {},
  ): ComponentSnapshot {
    const id = this.getComponentId(instance) ?? createComponentId(app.id, readUid(instance) ?? '')
    return {
      id,
      appId: app.id,
      parentId,
      name: readComponentName(instance),
      file: readComponentFile(instance),
      renderKey: readComponentRenderKey(instance, overrides.renderKey),
      inactive: overrides.inactive ?? isComponentInactive(instance),
      isFragment: isFragmentComponent(instance, app),
      tags: readComponentTags(instance, app, overrides.tags),
      updatedAt: 0,
    }
  }

  // A single VNode can contain tens of thousands of siblings. Keep the
  // ordinary walker for component roots, Suspense, KeepAlive and Vapor.
  async readSnapshotChildren(
    record: ComponentRecord,
    checkpoint: () => Promise<void> | undefined,
    invalidated: () => boolean,
  ): Promise<WalkedComponentChild[]> {
    const instance = record.instance
    const tree = readObjectProperty(instance, 'subTree')
    if (
      tree &&
      !isVaporInstance(instance) &&
      !isKeepAlive(instance) &&
      !readObjectProperty(tree, 'component') &&
      !readObjectProperty(tree, 'suspense')
    ) {
      const children = readUnknownProperty(tree, 'children')
      if (Array.isArray(children) && children.length >= 256) {
        const result: WalkedComponentChild[] = []
        const tags: ComponentTreeNodeTag[] = []
        for (const child of children) {
          if (child && typeof child === 'object') collectVNodeChildren(child, tags, result)
          const pause = checkpoint()
          if (pause) {
            await pause
            if (invalidated()) break
          }
        }
        return result
      }
    }
    return this.getComponentChildren(record)
  }

  refreshChild(
    parent: ComponentRecord,
    child: WalkedComponentChild,
    cache: ComponentDomOrderCache,
  ): ComponentRecord | undefined {
    const currentParent = readObjectProperty(child.instance, 'parent')
    if (currentParent && currentParent !== parent.instance) return
    return this.ensureComponent(
      parent.appId,
      child.instance,
      parent.instance,
      Date.now(),
      undefined,
      {
        inactive: parent.inactive || child.inactive,
        tags: child.tags,
        renderKey: child.renderKey,
      },
      cache,
    )
  }

  refreshDomOrder(
    record: Pick<ComponentRecord, 'instance' | 'domOrder'>,
    cache: ComponentDomOrderCache,
  ): void {
    record.domOrder = readComponentDomOrder(record.instance, cache)
  }

  refreshVaporChildRenderKeys(parent: ComponentRecord): boolean {
    let refreshed = false
    // Vue mounts the row before it creates the ForBlock that holds its key.
    for (const { instance, renderKey } of getInternalInstanceChildren(parent.instance)) {
      if (renderKey == null) continue
      const id = this.getComponentId(instance)
      const child = id && this.getComponent(id, parent.appId)
      if (child && child.parentId === parent.id && child.renderKey === undefined) {
        child.renderKey = readComponentRenderKey(instance, renderKey)
        refreshed = true
      }
    }
    return refreshed
  }

  toAppSnapshot(record: AppRecord, includeComponentCount = true): AppSnapshot {
    return {
      id: record.id,
      name: record.name,
      version: record.version,
      vapor: record.vapor,
      // Counted from the live tree: components outside the expanded tree have no record.
      componentCount: includeComponentCount ? this.listComponentInstances(record.id).length : 0,
    }
  }

  toComponentSnapshot(record: ComponentRecord): ComponentSnapshot {
    return createComponentSnapshot(record, this.getComponentChildCount(record))
  }
}

function createAppId(seed: number): AppId {
  return `app:${seed}`
}

function createComponentId(appId: AppId, uid: string | number): ComponentId {
  return `${appId}:${uid}`
}

function readUid(value: object): string | number | undefined {
  const uid = readUnknownProperty(value, 'uid')
  return typeof uid === 'string' || typeof uid === 'number' ? uid : undefined
}

function readAppName(app: object): string | undefined {
  const component = readObjectProperty(app, '_component')
  return component ? readStringProperty(component, 'name') : undefined
}

export function readComponentName(instance: object): string {
  const type = readComponentType(instance)
  if (type && (typeof type === 'object' || typeof type === 'function')) {
    const name =
      readStringProperty(type, 'displayName') ||
      readStringProperty(type, 'name') ||
      readStringProperty(type, '__name') ||
      readStringProperty(type, '__VUE_DEVTOOLS_COMPONENT_GUSSED_NAME__')
    if (name) return name
  }

  return 'Anonymous Component'
}

function readComponentFile(instance: object): string | undefined {
  const type = readObjectProperty(instance, 'type')
  return type ? readStringProperty(type, '__file') : undefined
}

function readComponentRenderKey(
  instance: object,
  walkedKey?: unknown,
): string | number | undefined {
  let value = walkedKey
  if (value == null) {
    const vapor = isVaporInstance(instance)
    const keyOwner = vapor ? instance : readObjectProperty(instance, 'vnode')
    if (!keyOwner) return
    value = readUnknownProperty(keyOwner, vapor ? '$key' : 'key')
  }
  if (value == null) return
  if (typeof value === 'number') return value
  if (typeof value === 'string') return `'${value}'`
  if (Array.isArray(value)) return 'Array'
  return 'Object'
}

function isComponentInactive(instance: object): boolean {
  let current: object | undefined = instance

  while (current) {
    if (readBooleanProperty(current, 'isDeactivated') === true) return true
    current = readObjectProperty(current, 'parent')
  }

  return false
}

function isFragmentComponent(instance: object, app: AppRecord): boolean {
  if (isVaporInstance(instance)) return isVaporFragmentRoot(readUnknownProperty(instance, 'block'))

  const subtree = readObjectProperty(instance, 'subTree')
  if (!subtree) return false
  return readUnknownProperty(subtree, 'type') === app.vueTypes?.Fragment
}

function isComponentHidden(instance: object): boolean {
  const type = readComponentType(instance)
  const devtools = type ? readObjectProperty(type, 'devtools') : undefined
  return devtools ? readBooleanProperty(devtools, 'hide') === true : false
}

function readComponentTags(
  instance: object,
  app: AppRecord,
  extraTags: ComponentTreeNodeTag[] = [],
): ComponentTreeNodeTag[] | undefined {
  const tags: ComponentTreeNodeTag[] = []
  const type = readComponentType(instance)

  if (!app.vapor && isVaporInstance(instance)) tags.push(VAPOR_TAG)
  if (typeof type === 'function') {
    tags.push({
      label: 'functional',
      textColor: 0x555555,
      backgroundColor: 0xeeeeee,
    })
  }

  const suspense = readObjectProperty(instance, 'suspense')
  const suspenseKey = suspense ? readStringProperty(suspense, 'suspenseKey') : undefined
  if (suspenseKey) {
    tags.push({
      label: suspenseKey,
      textColor: 0xffffff,
      backgroundColor: 0xe492e4,
    })
  }

  for (const tag of extraTags) {
    if (!tags.some((current) => current.label === tag.label)) tags.push(tag)
  }

  return tags.length ? tags : undefined
}

function readComponentDomOrder(
  instance: object,
  cache: ComponentDomOrderCache,
): number[] | undefined {
  const firstNode = getFirstInspectableRootNode(instance)
  const firstElement = toElement(firstNode)
  if (!firstElement?.parentElement) return [-1]

  const parentInstance = readObjectProperty(instance, 'parent')
  const roots = parentInstance && cache.getParentRoots(parentInstance)
  const indexList: number[] = []
  let element: Element | null = firstElement

  do {
    const parentElement: Element | null = element.parentElement
    if (!parentElement) break

    indexList.push(cache.indexOf(parentElement, element))
    element = parentElement
  } while (element.parentElement && roots?.size && !roots.has(element))

  return indexList.reverse()
}

// Mirrors VDOM: a root renders as a fragment when it is a list or a `v-for`.
function isVaporFragmentRoot(block: unknown): boolean {
  if (Array.isArray(block)) return block.length > 1 || isVaporFragmentRoot(block[0])
  if (!isVaporFragment(block)) return false
  if (isInteropFragment(block)) return false
  return isForFragment(block) || isVaporFragmentRoot(readUnknownProperty(block, 'nodes'))
}

function getInternalInstanceChildren(instance: object): WalkedComponentChild[] {
  if (isVaporInstance(instance)) {
    const block =
      readUnknownProperty(instance, 'pendingBlock') ?? readUnknownProperty(instance, 'block')
    return getInternalInstanceChildrenFromBlock(block)
  }
  const subtree = readObjectProperty(instance, 'subTree')
  return subtree ? getInternalInstanceChildrenFromVNode(subtree) : []
}

function getVaporTeleportChildren(instance?: object): WalkedComponentChild[] | undefined {
  if (!instance || !isVaporInstance(instance)) return
  const teleports = readUnknownProperty(instance, 'teleports')
  if (teleports instanceof Set && teleports.size)
    return [...teleports].flatMap((teleport) => getInternalInstanceChildrenFromBlock(teleport))
}

const TELEPORT_TAG: ComponentTreeNodeTag = {
  label: 'teleport',
  textColor: 0xffffff,
  backgroundColor: 0x8b5cf6,
}

const VAPOR_TAG: ComponentTreeNodeTag = {
  label: 'vapor',
  textColor: 0xffffff,
  backgroundColor: 0x0f766e,
}

// Walks a Vapor `Block` (Node | VaporComponentInstance | VaporFragment | Block[]).
function getInternalInstanceChildrenFromBlock(
  block: unknown,
  tags: ComponentTreeNodeTag[] = [],
  renderKey?: unknown,
): WalkedComponentChild[] {
  if (block == null || typeof block !== 'object') return []
  if (Array.isArray(block)) {
    return block.flatMap((child) => getInternalInstanceChildrenFromBlock(child, tags, renderKey))
  }
  if (isVaporInstance(block)) {
    return !isBeingDestroyed(block) && !isComponentHidden(block)
      ? [{ instance: block, tags, renderKey }]
      : []
  }
  if (!isVaporFragment(block)) return []
  if (isInteropFragment(block)) {
    return block.vnode ? getInternalInstanceChildrenFromVNode(block.vnode, tags) : []
  }
  const nextTags =
    isTeleportFragment(block) && !tags.includes(TELEPORT_TAG) ? [...tags, TELEPORT_TAG] : tags
  // Only a component directly inside a `v-for` item takes the item key.
  const nextKey = isForBlock(block) ? readUnknownProperty(block, 'key') : undefined
  return getInternalInstanceChildrenFromBlock(block.nodes, nextTags, nextKey)
}

function getInternalInstanceChildrenFromVNode(
  vnode: object,
  tags: ComponentTreeNodeTag[] = [],
): WalkedComponentChild[] {
  const result: WalkedComponentChild[] = []
  collectVNodeChildren(vnode, tags, result)
  return result
}

// Share one output array across element wrappers, including nested fragments.
function collectVNodeChildren(
  vnode: object,
  tags: ComponentTreeNodeTag[],
  result: WalkedComponentChild[],
): void {
  const component = readObjectProperty(vnode, 'component')
  if (component && !isBeingDestroyed(component) && !isComponentHidden(component)) {
    result.push({ instance: component, tags })
    return
  }

  const suspense = readObjectProperty(vnode, 'suspense')
  if (suspense) {
    const activeBranch = readObjectProperty(suspense, 'activeBranch')
    if (activeBranch) {
      const tag = {
        label:
          readBooleanProperty(suspense, 'isInFallback') === true
            ? 'suspense fallback'
            : 'suspense default',
        textColor: 0xffffff,
        backgroundColor: 0xe492e4,
      }
      collectVNodeChildren(activeBranch, [...tags, tag], result)
      return
    }
  }

  const children = readUnknownProperty(vnode, 'children')
  if (!Array.isArray(children)) return
  for (const child of children) {
    if (child != null && typeof child === 'object') collectVNodeChildren(child, tags, result)
  }
}

function isKeepAlive(instance: object): boolean {
  return (
    readBooleanProperty(readObjectProperty(instance, 'type') ?? {}, '__isKeepAlive') === true &&
    readUnknownProperty(instance, '__v_cache') instanceof Map
  )
}

function getKeepAliveCachedInstances(instance: object): InstanceRef[] {
  const cache = readUnknownProperty(instance, '__v_cache')
  if (!(cache instanceof Map)) return []

  // VDOM caches vnodes; Vapor caches instances or interop fragments wrapping a vnode.
  return Array.from(cache.values())
    .map((entry) => {
      if (entry == null || typeof entry !== 'object') return
      if (isVaporInstance(entry)) return entry
      const vnode = isInteropFragment(entry) ? entry.vnode : entry
      return vnode ? readObjectProperty(vnode, 'component') : undefined
    })
    .filter((component): component is InstanceRef => !!component)
}

function isBeingDestroyed(instance: object): boolean {
  return (
    readBooleanProperty(instance, 'isUnmounted') === true ||
    readBooleanProperty(instance, 'isUnmounting') === true ||
    readBooleanProperty(instance, '_isBeingDestroyed') === true
  )
}

function toElement(node: Node | undefined): Element | undefined {
  if (!node) return
  if (typeof Node === 'undefined') return
  if (node.nodeType === Node.ELEMENT_NODE) return node as Element
  return node.nodeType === Node.TEXT_NODE ? (node.parentElement ?? undefined) : undefined
}

function isElement(value: Element | undefined): value is Element {
  return !!value
}

function readComponentType(instance: object): unknown {
  return readUnknownProperty(instance, 'type')
}

function readStringProperty(target: object, key: string): string | undefined {
  const value = readUnknownProperty(target, key)
  return typeof value === 'string' ? value : undefined
}

function readObjectProperty(target: object, key: string): object | undefined {
  const value = readUnknownProperty(target, key)
  return value != null && typeof value === 'object' ? value : undefined
}

function readBooleanProperty(target: object, key: string): boolean | undefined {
  const value = readUnknownProperty(target, key)
  return typeof value === 'boolean' ? value : undefined
}

function readNestedObjectProperty(target: object, keys: string[]): object | undefined {
  let current: object | undefined = target
  for (const key of keys) {
    if (!current) return
    current = readObjectProperty(current, key)
  }
  return current
}

function readUnknownProperty(target: object, key: string): unknown {
  return (target as Record<string, unknown>)[key]
}
