// @vitest-environment happy-dom

import { expect, it } from 'vitest'
import { getRootNodesFromInstance } from '../../../packages/kit/src/runtime/component-inspector'
import { RuntimeRegistry } from '../../../packages/kit/src/runtime/registry'
import { createVaporTreeFixture } from '../../fixtures/runtime'

it('walks keyed rows, interop and cached children through Vapor fragments', () => {
  const { app, nestedChild } = createVaporTreeFixture()
  const registry = new RuntimeRegistry()
  registry.trackVaporChild(nestedChild)
  const { id } = registry.addApp(app, '3.6.0-rc.15', {}, 0)
  const nodes = registry
    .refreshComponentTree(id)
    .map((record) => registry.toComponentSnapshot(record))
  const node = (name: string) => nodes.find((node) => node.name === name)!

  expect(node('ListView')).toMatchObject({
    parentId: node('Root').id,
    isFragment: true,
    childCount: 1,
  })
  expect(node('Row')).toMatchObject({
    parentId: node('ListView').id,
    isFragment: false,
    renderKey: 0,
  })

  const keepAlive = node('VaporKeepAlive')
  expect(keepAlive).toMatchObject({ childCount: 2, isFragment: false })
  expect(node('ActiveView')).toMatchObject({ parentId: keepAlive.id, inactive: false })
  expect(node('CachedView')).toMatchObject({ parentId: keepAlive.id, inactive: true })

  for (const name of ['VdomView', 'NestedChild']) {
    expect(node(name).parentId).toBe(node('Root').id)
    expect(
      node(name).tags?.map((tag) => tag.label),
      name,
    ).toEqual(['teleport'])
  }
})

it('collects visible roots across a keyed slot, the active cache entry and teleported VDOM', () => {
  const { app } = createVaporTreeFixture()
  expect(getRootNodesFromInstance(app._instance).map((node) => node.nodeName)).toEqual([
    'LI',
    'ARTICLE',
    'EM',
    'SECTION',
  ])
})
