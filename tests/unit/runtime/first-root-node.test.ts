// @vitest-environment happy-dom

import { describe, expect, it } from 'vitest'
import {
  getFirstInspectableRootNode,
  getRootNodesFromInstance,
} from '../../../packages/kit/src/runtime/component-inspector'

describe('getFirstInspectableRootNode', () => {
  it('short-circuits on the first visible node matching getRootNodesFromInstance', () => {
    const first = document.createElement('span')
    const second = document.createElement('div')
    const comment = document.createComment('anchor')
    let trailingRead = false
    const trailingChild = {
      get el() {
        trailingRead = true
        return second
      },
    }
    const instance = {
      subTree: {
        children: [{ el: comment }, { el: first }, trailingChild],
      },
    }

    expect(getFirstInspectableRootNode(instance)).toBe(first)
    expect(trailingRead).toBe(false)
    expect(getFirstInspectableRootNode(instance)).toBe(
      getRootNodesFromInstance(instance).find(
        (node) => node.nodeType === Node.ELEMENT_NODE || node.nodeType === Node.TEXT_NODE,
      ),
    )
    expect(trailingRead).toBe(true)
  })
})
