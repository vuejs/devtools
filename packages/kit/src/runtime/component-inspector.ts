import type { ComponentRecord } from './registry'
import { isInteropFragment, isVaporFragment, isVaporInstance } from './vapor'
import type { AppId, ComponentId, InstanceRef } from './types'
import type { DevtoolsRuntime } from './runtime'

export interface ComponentInspectionResult {
  appId: AppId
  componentId: ComponentId
}

interface ActiveInspection {
  cancel(): void
}

export interface ComponentBounds {
  left: number
  top: number
  width: number
  height: number
}

export type ComponentInspectorDockRestore = () => Promise<void> | void

export interface ComponentInspectorDockController {
  closeForComponentInspection():
    | Promise<ComponentInspectorDockRestore | undefined>
    | ComponentInspectorDockRestore
    | undefined
}

const OVERLAY_ID = '__vue-devtools-component-inspector__'
const CARD_ID = '__vue-devtools-component-inspector__card__'
const NAME_ID = '__vue-devtools-component-inspector__name__'
const SIZE_ID = '__vue-devtools-component-inspector__size__'
const INSPECT_DOM_TARGET = '__VUE_DEVTOOLS_INSPECT_DOM_TARGET__'
const MAX_EXPOSED_INSTANCES = 5
const MAX_BOUNDS_NODES = 128
const PRESS_EVENTS = ['pointerdown', 'mousedown', 'pointerup', 'pointercancel', 'mouseup'] as const

interface CachedOverlayElements {
  document: Document
  overlay: HTMLElement
  card: HTMLSpanElement
  name: HTMLSpanElement
  size: HTMLElement
}

let activeInspection: ActiveInspection | undefined
let dockController: ComponentInspectorDockController | undefined
let cachedOverlay: CachedOverlayElements | undefined
const exposedInstances: InstanceRef[] = []

export function setComponentInspectorDockController(
  controller: ComponentInspectorDockController | undefined,
): void {
  dockController = controller
}

export function inspectComponentInPage(
  runtime: DevtoolsRuntime,
): Promise<ComponentInspectionResult | undefined> {
  const context = getBrowserContext()
  if (!context) return Promise.resolve(undefined)

  const inspectedWindow = context.window
  const inspectedDocument = context.document

  cancelComponentInspection()
  const vaporNodes = new VaporNodeOwnerIndex(runtime)

  return new Promise((resolve) => {
    let restoreDockPanel: (() => Promise<void>) | undefined
    let settled = false
    let frameResetScheduled = false
    let lastFrameTarget: EventTarget | null = null
    let lastFrameRecord: ComponentRecord | undefined

    function scheduleFrameReset() {
      if (frameResetScheduled) return
      frameResetScheduled = true
      const reset = () => {
        frameResetScheduled = false
        lastFrameTarget = null
        lastFrameRecord = undefined
      }
      if (typeof inspectedWindow.requestAnimationFrame === 'function')
        inspectedWindow.requestAnimationFrame(reset)
      else setTimeout(reset, 0)
    }

    async function finish(result?: ComponentInspectionResult) {
      if (settled) return
      settled = true

      inspectedWindow.removeEventListener('mouseover', onMouseOver, true)
      inspectedWindow.removeEventListener('click', onClick, true)
      inspectedWindow.removeEventListener('keydown', onKeyDown, true)
      // A press swallowed before finishing still owns its release; onPress removes them later.
      if (!swallowedPresses.size) removePressListeners()
      removeOverlay(inspectedDocument)

      if (activeInspection?.cancel === cancel) activeInspection = undefined
      await restoreDockPanelSafely(restoreDockPanel)
      resolve(result)
    }

    function cancel() {
      void finish()
    }

    function onMouseOver(event: MouseEvent) {
      if (frameResetScheduled && event.target != null && event.target === lastFrameTarget) return
      const record = findComponentRecord(runtime, vaporNodes, event)
      lastFrameTarget = event.target
      if (!record) {
        lastFrameRecord = undefined
        removeOverlay(inspectedDocument)
        scheduleFrameReset()
        return
      }
      if (
        frameResetScheduled &&
        record === lastFrameRecord &&
        hasConnectedOverlay(inspectedDocument)
      )
        return
      lastFrameRecord = record
      highlightComponent(inspectedDocument, record)
      scheduleFrameReset()
    }

    // Menus open and focus moves on press; swallow press and release like the click.
    // A release is swallowed only when its press was, so the page never gets half a pair.
    // Pointer pairs are matched by pointerId (released by pointerup or pointercancel),
    // mouse pairs by button.
    const swallowedPresses = new Set<number | string>()

    function removePressListeners() {
      for (const type of PRESS_EVENTS) inspectedWindow.removeEventListener(type, onPress, true)
    }

    function onPress(event: MouseEvent) {
      const key = event.type.startsWith('pointer')
        ? (event as PointerEvent).pointerId
        : `mouse:${event.button}`
      const isPress = event.type.endsWith('down')
      const swallow = isPress
        ? !settled && Boolean(findComponentRecord(runtime, vaporNodes, event))
        : swallowedPresses.has(key)
      if (isPress && swallow) swallowedPresses.add(key)
      else swallowedPresses.delete(key)
      if (settled && !swallowedPresses.size) removePressListeners()
      if (!swallow) return

      event.preventDefault()
      event.stopPropagation()
    }

    function onClick(event: MouseEvent) {
      // Hover lookups are throttled; the click must see nodes mounted since then.
      vaporNodes.invalidate()
      const record = findComponentRecord(runtime, vaporNodes, event)
      if (!record) return

      event.preventDefault()
      event.stopPropagation()
      void finish({ appId: record.appId, componentId: record.id })
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return

      event.preventDefault()
      void finish()
    }

    activeInspection = { cancel }

    // Capture so a parent `@mouseover.stop` cannot swallow the locator (issue-487).
    inspectedWindow.addEventListener('mouseover', onMouseOver, true)
    inspectedWindow.addEventListener('click', onClick, true)
    inspectedWindow.addEventListener('keydown', onKeyDown, true)
    for (const type of PRESS_EVENTS) inspectedWindow.addEventListener(type, onPress, true)
    void closeDockPanelForInspection()
      .then((restore) => {
        if (settled) {
          void restoreDockPanelSafely(restore)
          return
        }

        restoreDockPanel = restore
      })
      .catch(() => {})
  })
}

export function cancelComponentInspection(): void {
  activeInspection?.cancel()
  activeInspection = undefined
}

export function isComponentInspectionActive(): boolean {
  return activeInspection != null
}

export function getComponentRecordBounds(record: ComponentRecord): ComponentBounds | undefined {
  return getInstanceBounds(record.instance)
}

export function highlightComponentRecord(record: ComponentRecord): boolean {
  const context = getBrowserContext()
  if (!context) return false
  return highlightComponent(context.document, record)
}

export function unhighlightComponent(): void {
  const context = getBrowserContext()
  if (!context) return
  removeOverlay(context.document)
}

export function scrollToComponentRecord(record: ComponentRecord): boolean {
  const target = getInspectableRootNode(record.instance)
  if (!target) return false

  target.scrollIntoView({
    behavior: 'smooth',
    block: 'center',
    inline: 'center',
  })
  highlightComponentRecord(record)
  return true
}

export function exposeComponentDomTarget(record: ComponentRecord): boolean {
  const context = getBrowserContext()
  if (!context) return false

  const target = getInspectableRootNode(record.instance)
  if (!target) return false

  ;(context.window as unknown as Record<string, unknown>)[INSPECT_DOM_TARGET] = target
  return true
}

export function getComponentRenderCode(record: ComponentRecord): string | undefined {
  const instance = record.instance as Record<string, unknown>
  const type = readObjectProperty(record.instance, 'type')
  const render =
    readUnknownProperty(instance, 'render') ??
    (type ? readUnknownProperty(type, 'render') : undefined)
  if (typeof render === 'function') return normalizeFunctionIndentation(render.toString())

  const setup = type ? readUnknownProperty(type, 'setup') : undefined
  if (typeof setup === 'function') return normalizeFunctionIndentation(setup.toString())
}

function normalizeFunctionIndentation(source: string): string {
  const lines = source.split('\n')
  if (lines.length < 2) return source

  const indents = lines
    .slice(1)
    .filter((line) => line.trim())
    .map((line) => line.match(/^[\t ]*/)?.[0] ?? '')
  if (!indents.length) return source

  let commonIndent = indents[0]!
  for (const indent of indents.slice(1)) {
    while (commonIndent && !indent.startsWith(commonIndent))
      commonIndent = commonIndent.slice(0, -1)
  }
  if (!commonIndent) return source

  return [
    lines[0],
    ...lines
      .slice(1)
      .map((line) => (line.startsWith(commonIndent) ? line.slice(commonIndent.length) : line)),
  ].join('\n')
}

export function exposeComponentInstance(record: ComponentRecord): void {
  const context = getBrowserContext()
  if (!context) return

  const target = context.window as unknown as Record<string, unknown>
  target.$vm = record.instance

  if (exposedInstances[0] === record.instance) return

  exposedInstances.unshift(record.instance)
  if (exposedInstances.length > MAX_EXPOSED_INSTANCES)
    exposedInstances.splice(MAX_EXPOSED_INSTANCES)

  exposedInstances.forEach((instance, index) => {
    target[`$vm${index}`] = instance
  })
}

let globalValueSeed = 0

/**
 * Exposes the real runtime value (not its serialized preview) on the page as
 * a stable `$tempN` global, mirroring the browser console convention. Returns
 * the variable name so the UI can tell the user where to find it.
 */
export function exposeValueAsGlobal(value: unknown): string | undefined {
  const context = getBrowserContext()
  if (!context) return

  const target = context.window as unknown as Record<string, unknown>
  const name = `$temp${++globalValueSeed}`
  target[name] = value
  target.$temp = value
  return name
}

// Vapor-rendered nodes carry no `__vueParentComponent`, so the picker maps each node
// a Vapor instance renders directly (not through a child component) back to it.
// Vapor `v-if` / `v-for` swap nodes without any devtools event, so the index is
// rebuilt on lookup once it is older than `VAPOR_INDEX_TTL_MS`.
const VAPOR_INDEX_TTL_MS = 250

class VaporNodeOwnerIndex {
  private owners: WeakMap<Node, InstanceRef> | undefined
  private builtAt = 0

  constructor(private readonly runtime: DevtoolsRuntime) {}

  invalidate(): void {
    this.owners = undefined
  }

  get(node: Node): InstanceRef | undefined {
    if (!this.owners || Date.now() - this.builtAt >= VAPOR_INDEX_TTL_MS) this.build()
    return this.owners!.get(node)
  }

  private build() {
    const owners = new WeakMap<Node, InstanceRef>()
    const visited = new Set<object>()
    const stack: object[] = []
    const apps = this.runtime.registry.listApps()
    for (const app of apps) if (app.rootInstance) stack.push(app.rootInstance)

    while (stack.length) {
      const instance = stack.pop()!
      if (visited.has(instance)) continue
      visited.add(instance)
      if (isVaporInstance(instance)) {
        for (const node of getOwnNodesFromBlock(readUnknownProperty(instance, 'block')))
          owners.set(node, instance)

        // An element block's nested teleports are tracked separately on the instance.
        const teleports = readUnknownProperty(instance, 'teleports')
        if (teleports instanceof Set) {
          for (const teleport of teleports) {
            for (const node of getOwnNodesFromBlock(teleport)) owners.set(node, instance)
          }
        }
      }
      for (const child of this.runtime.registry.getInstanceChildren(instance))
        stack.push(child.instance)
    }

    // A nested custom element's host can also be a node in its parent's block.
    for (const { rootInstance, vapor } of apps) {
      if (!vapor || !rootInstance) continue
      const host = readUnknownProperty(rootInstance, 'ce')
      if (isNode(host)) owners.set(host, rootInstance)
    }
    this.owners = owners
    this.builtAt = Date.now()
  }
}

// Nodes a Vapor block renders itself; child instances and interop VNodes own theirs.
function getOwnNodesFromBlock(block: unknown): Node[] {
  if (isNode(block)) return [block]
  if (Array.isArray(block)) return block.flatMap(getOwnNodesFromBlock)
  if (!isVaporFragment(block) || isInteropFragment(block)) return []
  return getOwnNodesFromBlock(block.nodes)
}

function findComponentRecord(
  runtime: DevtoolsRuntime,
  vaporNodes: VaporNodeOwnerIndex,
  event: MouseEvent,
): ComponentRecord | undefined {
  const targets = typeof event.composedPath === 'function' ? event.composedPath() : [event.target]

  for (const target of targets) {
    const record = findComponentRecordFromTarget(runtime, vaporNodes, target)
    if (record) return record
  }

  return findComponentRecordFromTarget(runtime, vaporNodes, event.target)
}

function findComponentRecordFromTarget(
  runtime: DevtoolsRuntime,
  vaporNodes: VaporNodeOwnerIndex,
  target: EventTarget | null,
): ComponentRecord | undefined {
  let node = isNode(target) ? target : undefined

  while (node) {
    let owner = readObjectProperty(node, '__vueParentComponent')
    // Only a custom element host can override a VDOM owner. Keep ordinary VDOM picks off the index.
    if (!owner || (node instanceof Element && node.localName.includes('-'))) {
      const vaporOwner = vaporNodes.get(node)
      if (!owner || (vaporOwner && readUnknownProperty(vaporOwner, 'ce') === node))
        owner = vaporOwner
    }
    const record = findComponentRecordFromInstance(runtime, owner)
    if (record) return record

    node = node.parentNode ?? undefined
  }
}

function findComponentRecordFromInstance(
  runtime: DevtoolsRuntime,
  instance: unknown,
): ComponentRecord | undefined {
  let current = isObject(instance) ? instance : undefined
  const missing: InstanceRef[] = []
  const visited = new Set<object>()

  while (current && !visited.has(current)) {
    visited.add(current)
    const componentId = runtime.registry.getComponentId(current)
    let record = componentId ? runtime.registry.getComponent(componentId) : undefined
    if (record) {
      for (const child of missing.reverse()) {
        const next = runtime.registry.ensureComponent(
          record.appId,
          child,
          record.instance,
          Date.now(),
        )
        if (!next || next.hidden) return record
        record = next
      }
      return record
    }

    missing.push(current)
    current = readObjectProperty(current, 'parent')
  }
}

function highlightComponent(document: Document, record: ComponentRecord): boolean {
  const bounds = getInstanceBounds(record.instance)
  if (!bounds || (!bounds.width && !bounds.height)) return false

  const { overlay, card, name, size } = getOrCreateOverlay(document)

  Object.assign(overlay.style, {
    display: 'block',
    left: `${round(bounds.left)}px`,
    top: `${round(bounds.top)}px`,
    width: `${round(bounds.width)}px`,
    height: `${round(bounds.height)}px`,
  } satisfies Partial<CSSStyleDeclaration>)

  if (card) {
    Object.assign(card.style, {
      top: bounds.top < 35 ? '0' : '-35px',
    } satisfies Partial<CSSStyleDeclaration>)
  }

  if (name) name.textContent = `<${record.name}>  `
  if (size) size.textContent = `${round(bounds.width)} x ${round(bounds.height)}`
  return true
}

function hasConnectedOverlay(document: Document): boolean {
  return !!(
    cachedOverlay &&
    cachedOverlay.document === document &&
    cachedOverlay.overlay.isConnected
  )
}

function getOrCreateOverlay(document: Document): CachedOverlayElements {
  if (hasConnectedOverlay(document)) return cachedOverlay!

  const current = document.getElementById(OVERLAY_ID)
  if (current) {
    const elements: CachedOverlayElements = {
      document,
      overlay: current,
      card: document.getElementById(CARD_ID) as HTMLSpanElement,
      name: document.getElementById(NAME_ID) as HTMLSpanElement,
      size: document.getElementById(SIZE_ID) as HTMLElement,
    }
    cachedOverlay = elements
    return elements
  }

  const overlay = document.createElement('div')
  overlay.id = OVERLAY_ID
  Object.assign(overlay.style, {
    zIndex: '2147483640',
    position: 'fixed',
    inset: 'auto',
    display: 'block',
    margin: '0',
    overflow: 'visible',
    padding: '0',
    backgroundColor: '#42b88325',
    border: '1px solid #42b88350',
    borderRadius: '5px',
    transition: 'all 0.1s ease-in',
    pointerEvents: 'none',
  } satisfies Partial<CSSStyleDeclaration>)

  const card = document.createElement('span')
  card.id = CARD_ID
  Object.assign(card.style, {
    fontFamily: 'Arial, Helvetica, sans-serif',
    padding: '5px 8px',
    borderRadius: '4px',
    textAlign: 'left',
    position: 'absolute',
    left: '0',
    color: '#e9e9e9',
    fontSize: '14px',
    fontWeight: '600',
    lineHeight: '24px',
    backgroundColor: '#42b883',
    boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1), 0 1px 2px -1px rgba(0, 0, 0, 0.1)',
  } satisfies Partial<CSSStyleDeclaration>)

  const name = document.createElement('span')
  name.id = NAME_ID

  const size = document.createElement('i')
  size.id = SIZE_ID
  Object.assign(size.style, {
    display: 'inline-block',
    fontWeight: '400',
    fontStyle: 'normal',
    fontSize: '12px',
    opacity: '0.7',
  } satisfies Partial<CSSStyleDeclaration>)

  card.append(name, size)
  overlay.append(card)
  document.body.append(overlay)

  const elements: CachedOverlayElements = { document, overlay, card, name, size }
  cachedOverlay = elements
  return elements
}

function removeOverlay(document: Document) {
  if (cachedOverlay?.document === document) {
    cachedOverlay.overlay.remove()
    cachedOverlay = undefined
    return
  }
  document.getElementById(OVERLAY_ID)?.remove()
}

function getInstanceBounds(instance: InstanceRef): ComponentBounds | undefined {
  const nodes = getRootNodesFromInstance(instance)
  if (!nodes.length) return

  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  let found = false

  const count = nodes.length
  if (count <= MAX_BOUNDS_NODES) {
    for (let i = 0; i < count; i++) {
      const rect = getNodeRect(nodes[i]!)
      if (!rect) continue
      found = true
      if (rect.left < left) left = rect.left
      if (rect.top < top) top = rect.top
      const rectRight = rect.left + rect.width
      const rectBottom = rect.top + rect.height
      if (rectRight > right) right = rectRight
      if (rectBottom > bottom) bottom = rectBottom
    }
  } else {
    // Sample evenly including first and last nodes so huge Fragments stay O(1)
    // and never blow the call stack or trigger thousands of layout reads.
    const lastIndex = count - 1
    for (let sample = 0; sample < MAX_BOUNDS_NODES; sample++) {
      const index = Math.floor((sample * lastIndex) / (MAX_BOUNDS_NODES - 1))
      const rect = getNodeRect(nodes[index]!)
      if (!rect) continue
      found = true
      if (rect.left < left) left = rect.left
      if (rect.top < top) top = rect.top
      const rectRight = rect.left + rect.width
      const rectBottom = rect.top + rect.height
      if (rectRight > right) right = rectRight
      if (rectBottom > bottom) bottom = rectBottom
    }
  }

  if (!found) return

  return {
    left,
    top,
    width: right - left,
    height: bottom - top,
  }
}

export function getFirstInspectableRootNode(
  instance: InstanceRef,
  seen = new Set<object>(),
): Node | undefined {
  if (seen.has(instance)) return
  seen.add(instance)

  if (isVaporInstance(instance))
    return getFirstRootNodeFromBlock(readUnknownProperty(instance, 'block'), seen)

  const subtree = readObjectProperty(instance, 'subTree') ?? readObjectProperty(instance, 'vnode')
  return subtree ? getFirstRootNodeFromVNode(subtree, seen) : undefined
}

export function getRootNodesFromInstance(instance: InstanceRef, seen = new Set<object>()): Node[] {
  if (seen.has(instance)) return []
  seen.add(instance)

  if (isVaporInstance(instance))
    return getRootNodesFromBlock(readUnknownProperty(instance, 'block'), seen)

  const subtree = readObjectProperty(instance, 'subTree') ?? readObjectProperty(instance, 'vnode')
  return subtree ? getRootNodesFromVNode(subtree, seen) : []
}

function getInspectableRootNode(instance: InstanceRef): Element | undefined {
  const node = getFirstInspectableRootNode(instance)
  if (!node) return
  if (node.nodeType === Node.ELEMENT_NODE) return node as Element
  if (node.nodeType === Node.TEXT_NODE && node.parentElement) return node.parentElement
}

function getFirstRootNodeFromVNode(vnode: object, seen: Set<object>): Node | undefined {
  if (seen.has(vnode)) return
  seen.add(vnode)

  const component = readObjectProperty(vnode, 'component')
  if (component) return getFirstInspectableRootNode(component, seen)

  const suspense = readObjectProperty(vnode, 'suspense')
  const activeBranch = suspense ? readObjectProperty(suspense, 'activeBranch') : undefined
  if (activeBranch) return getFirstRootNodeFromVNode(activeBranch, seen)

  const el = readUnknownProperty(vnode, 'el')
  if (isNode(el) && isVisibleRootNode(el)) return el

  const children = readUnknownProperty(vnode, 'children')
  if (!Array.isArray(children)) return isNode(el) && isVisibleRootNode(el) ? el : undefined

  for (const child of children) {
    if (!isObject(child)) continue
    const found = getFirstRootNodeFromVNode(child, seen)
    if (found) return found
  }
}

function getFirstRootNodeFromBlock(block: unknown, seen: Set<object>): Node | undefined {
  if (isNode(block)) return isVisibleRootNode(block) && !isEmptyText(block) ? block : undefined
  if (Array.isArray(block)) {
    for (const child of block) {
      const found = getFirstRootNodeFromBlock(child, seen)
      if (found) return found
    }
    return
  }
  if (isVaporInstance(block)) return getFirstInspectableRootNode(block as InstanceRef, seen)
  if (!isVaporFragment(block)) return
  if (isInteropFragment(block))
    return block.vnode ? getFirstRootNodeFromVNode(block.vnode, seen) : undefined
  return getFirstRootNodeFromBlock(block.nodes, seen)
}

function getRootNodesFromVNode(vnode: object, seen: Set<object>): Node[] {
  if (seen.has(vnode)) return []
  seen.add(vnode)

  const component = readObjectProperty(vnode, 'component')
  if (component) return getRootNodesFromInstance(component, seen)

  const suspense = readObjectProperty(vnode, 'suspense')
  const activeBranch = suspense ? readObjectProperty(suspense, 'activeBranch') : undefined
  if (activeBranch) return getRootNodesFromVNode(activeBranch, seen)

  const el = readUnknownProperty(vnode, 'el')
  if (isNode(el) && isVisibleRootNode(el)) return [el]

  const children = readUnknownProperty(vnode, 'children')
  if (!Array.isArray(children)) return isNode(el) ? [el] : []

  return children.flatMap((child) => (isObject(child) ? getRootNodesFromVNode(child, seen) : []))
}

// Walks a Vapor `Block` (Node | VaporComponentInstance | VaporFragment | Block[]).
// Fragment anchors are comments or empty text and are dropped as invisible nodes.
function getRootNodesFromBlock(block: unknown, seen: Set<object>): Node[] {
  if (isNode(block)) return isVisibleRootNode(block) && !isEmptyText(block) ? [block] : []
  if (Array.isArray(block)) return block.flatMap((child) => getRootNodesFromBlock(child, seen))
  if (isVaporInstance(block)) return getRootNodesFromInstance(block as InstanceRef, seen)
  if (!isVaporFragment(block)) return []
  if (isInteropFragment(block)) return block.vnode ? getRootNodesFromVNode(block.vnode, seen) : []
  return getRootNodesFromBlock(block.nodes, seen)
}

function getNodeRect(node: Node): ComponentBounds | undefined {
  if (node.nodeType === Node.ELEMENT_NODE && 'getBoundingClientRect' in node) {
    const rect = (node as Element).getBoundingClientRect()
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    }
  }

  if (node.nodeType === Node.TEXT_NODE && node.ownerDocument) {
    const range = node.ownerDocument.createRange()
    range.selectNode(node)
    const rect = range.getBoundingClientRect()
    range.detach()
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    }
  }
}

function isVisibleRootNode(node: Node): boolean {
  return node.nodeType === Node.ELEMENT_NODE || node.nodeType === Node.TEXT_NODE
}

function getBrowserContext(): { window: Window; document: Document } | undefined {
  if (typeof window === 'undefined' || !window.document) return
  return {
    window,
    document: window.document,
  }
}

async function closeDockPanelForInspection(): Promise<(() => Promise<void>) | undefined> {
  const restore = await dockController?.closeForComponentInspection()
  if (!restore) return
  return async () => {
    await restore()
  }
}

async function restoreDockPanelSafely(restore: ComponentInspectorDockRestore | undefined) {
  if (!restore) return
  try {
    await restore()
  } catch {
    // Restoring the dock is best-effort; inspect result delivery should not be blocked by it.
  }
}

function isEmptyText(node: Node): boolean {
  return node.nodeType === Node.TEXT_NODE && !node.textContent
}

function isNode(value: unknown): value is Node {
  return typeof Node !== 'undefined' && value instanceof Node
}

function isObject(value: unknown): value is object {
  return value != null && typeof value === 'object'
}

function readObjectProperty(value: object, key: string): object | undefined {
  const property = readUnknownProperty(value, key)
  return isObject(property) ? property : undefined
}

function readUnknownProperty(value: object, key: string): unknown {
  return (value as Record<string, unknown>)[key]
}

function round(value: number): number {
  return Math.round(value * 100) / 100
}
