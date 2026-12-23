import { describe, expect, it } from 'vitest'
import type {
  ComponentTreeNodeSnapshot,
  ReactivityGraphNode,
} from '../../../packages/kit/src/protocol'
import { buildComponentTree } from '../../../packages/client/src/composables/component-tree'
import { applyComponentTreePatches } from '../../../packages/client/src/utils/component-tree-patches'
import { matchesGraphSearch } from '../../../packages/client/src/utils/reactivity-graph-display'

describe('component tree patches and graph search performance', () => {
  it('preserves sibling reorder semantics when reordering only the target parent children', () => {
    const nodes: ComponentTreeNodeSnapshot[] = [
      { id: 'root', appId: 'app:0', name: 'Root', updatedAt: 1, childCount: 2 },
      { id: 'p1', appId: 'app:0', parentId: 'root', name: 'P1', updatedAt: 1, childCount: 3 },
      { id: 'a', appId: 'app:0', parentId: 'p1', name: 'A', updatedAt: 1, childCount: 0 },
      { id: 'b', appId: 'app:0', parentId: 'p1', name: 'B', updatedAt: 1, childCount: 0 },
      { id: 'c', appId: 'app:0', parentId: 'p1', name: 'C', updatedAt: 1, childCount: 0 },
      { id: 'p2', appId: 'app:0', parentId: 'root', name: 'P2', updatedAt: 1, childCount: 0 },
    ]

    const next = applyComponentTreePatches(nodes, [
      { op: 'reorder', parentId: 'p1', children: ['c', 'a'] },
    ])
    expect(next.map((node) => node.id)).toEqual(['root', 'p1', 'c', 'a', 'b', 'p2'])
  })

  it('memoizes hidden ancestor resolution in buildComponentTree under negative filters', () => {
    const nodes: ComponentTreeNodeSnapshot[] = [
      { id: 'root', appId: 'app:0', name: 'Root', updatedAt: 1, childCount: 1 },
      { id: 'h1', appId: 'app:0', parentId: 'root', name: 'Hidden', updatedAt: 1, childCount: 1 },
      { id: 'h2', appId: 'app:0', parentId: 'h1', name: 'Hidden', updatedAt: 1, childCount: 2 },
      { id: 'leaf1', appId: 'app:0', parentId: 'h2', name: 'Leaf1', updatedAt: 1, childCount: 0 },
      { id: 'leaf2', appId: 'app:0', parentId: 'h2', name: 'Leaf2', updatedAt: 1, childCount: 0 },
    ]

    const tree = buildComponentTree(nodes, '-Hidden')
    expect(tree).toHaveLength(1)
    expect(tree[0]?.id).toBe('root')
    expect(tree[0]?.children?.map((child) => child.id)).toEqual(['leaf1', 'leaf2'])
  })

  it('short-circuits matchesGraphSearch before formatting data payload when label matches', () => {
    let dataRead = false
    const node: ReactivityGraphNode = {
      id: 'n1',
      type: 'ref',
      label: 'counter',
      data: {
        get value() {
          dataRead = true
          return { large: true }
        },
      },
    }

    expect(matchesGraphSearch(node, 'count')).toBe(true)
    expect(dataRead).toBe(false)
    expect(matchesGraphSearch(node, 'large')).toBe(true)
    expect(dataRead).toBe(true)
  })
})
