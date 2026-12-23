// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('domOrder reuse on component updates', () => {
  it('reuses cached domOrder on ordinary component updates without traversing the DOM', () => {
    const runtime = createDevtoolsRuntime()
    const parentEl = document.createElement('div')
    const childEl = document.createElement('span')
    parentEl.append(childEl)
    document.body.append(parentEl)

    const root = {
      uid: 0,
      type: { name: 'Root' },
      subTree: { el: parentEl, children: [] as unknown[] },
    }
    const child = { uid: 1, parent: root, type: { name: 'Child' }, subTree: { el: childEl } }
    root.subTree.children.push({ component: child })

    runtime.dispatch({
      type: 'app:init',
      app: { _component: { name: 'App' }, _instance: root },
      version: '3.5.0',
      vueTypes: {},
      time: 1,
    })
    const initial = runtime.registry.ensureComponent('app:0', child, root, 1)
    expect(initial?.domOrder).toEqual([0])

    const childNodesGetter = vi.spyOn(parentEl, 'childNodes', 'get')
    runtime.registry.apply({
      type: 'component:update',
      appId: 'app:0',
      app: {},
      instance: child,
      parent: root,
      time: 2,
    })

    expect(childNodesGetter).not.toHaveBeenCalled()
    expect(runtime.registry.getComponent('app:0:1', 'app:0')?.domOrder).toEqual([0])
    runtime.dispose()
  })

  it('recomputes domOrder on update when the previous domOrder was a [-1] placeholder', () => {
    const runtime = createDevtoolsRuntime()
    const parentEl = document.createElement('div')
    const childEl = document.createElement('span')
    document.body.append(parentEl)

    const root = { uid: 0, type: { name: 'Root' }, subTree: { el: parentEl } }
    const child: Record<string, unknown> = {
      uid: 1,
      parent: root,
      type: { name: 'AsyncChild' },
      subTree: { el: document.createComment('v-if') },
    }
    runtime.dispatch({
      type: 'app:init',
      app: { _component: { name: 'App' }, _instance: root },
      version: '3.5.0',
      vueTypes: {},
      time: 1,
    })
    const initial = runtime.registry.ensureComponent('app:0', child, root, 1)
    expect(initial?.domOrder).toEqual([-1])

    parentEl.append(childEl)
    child.subTree = { el: childEl }
    runtime.registry.apply({
      type: 'component:update',
      appId: 'app:0',
      app: {},
      instance: child,
      parent: root,
      time: 2,
    })

    expect(runtime.registry.getComponent('app:0:1', 'app:0')?.domOrder).toEqual([0])
    runtime.dispose()
  })
})
