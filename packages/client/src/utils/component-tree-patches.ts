import type { ComponentTreeNodeSnapshot, ComponentTreePatch } from '@vue/devtools-kit'

// Snapshots are immutable. Attribute-only patches can share their positional
// index without rebuilding parent/child maps or walking the tree again.
const snapshotIndices = new WeakMap<ComponentTreeNodeSnapshot[], Map<string, number>>()

export function applyComponentTreePatches(
  nodes: ComponentTreeNodeSnapshot[],
  patches: ComponentTreePatch[],
): ComponentTreeNodeSnapshot[] {
  if (!patches.length) return nodes
  if (
    patches.every(
      (patch) =>
        patch.op === 'update' && !('parentId' in patch.changes) && !('id' in patch.changes),
    )
  ) {
    let index = snapshotIndices.get(nodes)
    if (!index) {
      index = new Map(nodes.map((node, position) => [node.id, position]))
      snapshotIndices.set(nodes, index)
    }
    let next: ComponentTreeNodeSnapshot[] | undefined
    for (const patch of patches) {
      if (patch.op !== 'update') continue
      const position = index.get(patch.id)
      if (position == null) continue
      next ??= nodes.slice()
      next[position] = { ...next[position]!, ...patch.changes }
    }
    if (!next) return nodes
    snapshotIndices.set(next, index)
    return next
  }
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const children = new Map<string | undefined, Set<string>>()

  function addChild(node: ComponentTreeNodeSnapshot) {
    const parentId = node.parentId
    const siblings = children.get(parentId) ?? new Set<string>()
    siblings.add(node.id)
    children.set(parentId, siblings)
  }
  for (const node of nodes) addChild(node)

  for (const patch of patches) {
    switch (patch.op) {
      case 'insert':
      case 'update': {
        const id = patch.op === 'insert' ? patch.node.id : patch.id
        const previous = byId.get(id)
        if (patch.op === 'update' && !previous) break
        const next = patch.op === 'insert' ? patch.node : { ...previous!, ...patch.changes }
        byId.set(id, next)
        if (!previous || previous.parentId !== next.parentId) {
          if (previous) children.get(previous.parentId)?.delete(id)
          addChild(next)
        }
        break
      }
      case 'remove': {
        const queue = [patch.id]
        for (const id of queue) {
          for (const childId of children.get(id) ?? []) queue.push(childId)
          const node = byId.get(id)
          if (node) children.get(node.parentId)?.delete(id)
          children.delete(id)
          byId.delete(id)
        }
        break
      }
      case 'reorder':
        reorderSiblings(children, patch.parentId, patch.children)
        break
    }
  }

  return orderComponentTree(byId, children)
}

// Siblings render in insertion order, so move the listed ones to the first
// listed sibling's slot in the given order — touching only this parent's children.
function reorderSiblings(
  children: Map<string | undefined, Set<string>>,
  parentId: string | undefined,
  order: string[],
): void {
  const siblings = children.get(parentId)
  if (!siblings || siblings.size < 2) return
  const listed = new Set(order)
  const next = new Set<string>()
  let placed = false
  for (const id of siblings) {
    if (!listed.has(id)) {
      next.add(id)
    } else if (!placed) {
      placed = true
      for (const orderedId of order) {
        if (siblings.has(orderedId)) next.add(orderedId)
      }
    }
  }
  children.set(parentId, next)
}

function orderComponentTree(
  byId: Map<string, ComponentTreeNodeSnapshot>,
  children: Map<string | undefined, Set<string>>,
): ComponentTreeNodeSnapshot[] {
  // The kit also tracks branches expanded by other panels. Walk only from
  // real roots after the entire batch, so a parent may follow its children.
  // Expanding an unloaded branch later reads its current children.
  const ordered: ComponentTreeNodeSnapshot[] = []
  const visited = new Set<string>()
  const rootIds = children.get(undefined)
  if (!rootIds?.size) return ordered
  const stack: ComponentTreeNodeSnapshot[] = []
  const roots: ComponentTreeNodeSnapshot[] = []
  for (const id of rootIds) {
    const node = byId.get(id)
    if (node) roots.push(node)
  }
  for (let index = roots.length - 1; index >= 0; index--) stack.push(roots[index]!)
  while (stack.length) {
    const node = stack.pop()!
    if (visited.has(node.id)) continue
    visited.add(node.id)
    ordered.push(node)
    const childIds = children.get(node.id)
    if (!childIds?.size) continue
    const descendants: ComponentTreeNodeSnapshot[] = []
    for (const id of childIds) {
      const child = byId.get(id)
      if (child) descendants.push(child)
    }
    for (let index = descendants.length - 1; index >= 0; index--) stack.push(descendants[index]!)
  }
  return ordered
}
