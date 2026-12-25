// @vitest-environment happy-dom

import type { DevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cancelComponentInspection,
  inspectComponentInPage,
} from '../../../packages/kit/src/runtime/component-inspector'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'

const OVERLAY_ID = '__vue-devtools-component-inspector__'
const NAME_ID = '__vue-devtools-component-inspector__name__'

// issue-487: https://github.com/vuejs/devtools/issues/487
describe('component inspector page locator', () => {
  let runtime: DevtoolsRuntime | undefined

  afterEach(() => {
    cancelComponentInspection()
    runtime?.dispose()
    runtime = undefined
    document.getElementById(OVERLAY_ID)?.remove()
    document.body.replaceChildren()
    delete (HTMLElement.prototype as Partial<HTMLElement>).showPopover
  })

  it('highlights and selects a nested child when a parent stops bubble mouseover', async () => {
    runtime = createDevtoolsRuntime()
    const { child, childId } = mountStoppedParentTree(runtime)
    const inspection = inspectComponentInPage(runtime)

    child.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }))

    expect(document.getElementById(NAME_ID)?.textContent).toBe('<Child>  ')

    child.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))

    await expect(inspection).resolves.toEqual({ appId: 'app:0', componentId: childId })
    expect(document.getElementById(OVERLAY_ID)).toBeNull()
  })

  it('clears a stale hover and does not intercept a non-Vue click', async () => {
    runtime = createDevtoolsRuntime()
    const { child, childId } = mountStoppedParentTree(runtime)
    const outside = document.createElement('button')
    document.body.append(outside)
    const inspection = inspectComponentInPage(runtime)
    child.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    outside.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    expect(document.getElementById(OVERLAY_ID)).toBeNull()
    const press = new PointerEvent('pointerdown', { bubbles: true, cancelable: true })
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    outside.dispatchEvent(press)
    outside.dispatchEvent(click)
    expect(press.defaultPrevented).toBe(false)
    expect(click.defaultPrevented).toBe(false)
    child.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await expect(inspection).resolves.toEqual({ appId: 'app:0', componentId: childId })
  })

  // https://github.com/vuejs/devtools/issues/1177
  it('keeps the selecting press and click away from the page', async () => {
    runtime = createDevtoolsRuntime()
    const { child, childId } = mountStoppedParentTree(runtime)
    const received: string[] = []
    const events = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].map((type) => {
      child.addEventListener(type, () => received.push(type))
      const EventType = type.startsWith('pointer') ? PointerEvent : MouseEvent
      return new EventType(type, { bubbles: true, cancelable: true })
    })
    const inspection = inspectComponentInPage(runtime)

    for (const event of events) child.dispatchEvent(event)

    await expect(inspection).resolves.toEqual({ appId: 'app:0', componentId: childId })
    expect(received).toEqual([])
    expect(events.map((event) => event.defaultPrevented)).toEqual([true, true, true, true, true])

    child.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
    expect(received).toEqual(['pointerdown'])
  })

  it('keeps press and release paired when a drag crosses a component', async () => {
    runtime = createDevtoolsRuntime()
    const { child } = mountStoppedParentTree(runtime)
    const outside = document.createElement('div')
    document.body.append(outside)
    const received: string[] = []
    const listeners = new AbortController()
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'pointercancel', 'mouseup'])
      document.addEventListener(type, () => received.push(type), { signal: listeners.signal })
    const drag = (from: Element, to: Element) => {
      from.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
      from.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
      to.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }))
      to.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }))
    }
    const inspection = inspectComponentInPage(runtime)

    drag(outside, child)
    expect(received).toEqual(['pointerdown', 'mousedown', 'pointerup', 'mouseup'])

    received.length = 0
    drag(child, outside)
    expect(received).toEqual([])

    const pointer = (type: string, pointerId: number, target: Element) =>
      target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId }))
    pointer('pointerdown', 1, child)
    pointer('pointerdown', 2, outside)
    pointer('pointerup', 1, outside)
    pointer('pointerup', 2, child)
    expect(received).toEqual(['pointerdown', 'pointerup'])

    // A touch that turns into a scroll ends with pointercancel instead of pointerup.
    received.length = 0
    pointer('pointerdown', 3, child)
    pointer('pointercancel', 3, child)
    expect(received).toEqual([])

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await expect(inspection).resolves.toBeUndefined()
    listeners.abort()
  })

  it('keeps the release of a swallowed press after the picker closes', async () => {
    runtime = createDevtoolsRuntime()
    const { child } = mountStoppedParentTree(runtime)
    const received: string[] = []
    const listeners = new AbortController()
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup'])
      document.addEventListener(type, () => received.push(type), { signal: listeners.signal })
    const inspection = inspectComponentInPage(runtime)

    child.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
    child.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await expect(inspection).resolves.toBeUndefined()
    child.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }))
    child.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }))
    expect(received).toEqual([])

    child.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
    child.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }))
    expect(received).toEqual(['pointerdown', 'pointerup'])
    listeners.abort()
  })

  it('registers an unloaded child and returns its path without loading siblings', async () => {
    runtime = createDevtoolsRuntime({ budget: { components: { maxInitialDepth: 0 } } })
    const { child, childInstance } = mountStoppedParentTree(runtime, false)
    const leaf = document.createElement('b')
    child.append(leaf)
    const instance = {
      uid: 2,
      parent: childInstance,
      type: { name: 'Leaf' },
      subTree: { el: leaf },
    }
    Object.assign(leaf, { __vueParentComponent: instance })
    stubBounds(leaf, { left: 10, top: 10, width: 20, height: 10 })
    expect(runtime.registry.getComponentId(childInstance)).toBeUndefined()
    const inspection = runtime.query({ type: 'components:inspect' })
    leaf.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    expect(document.getElementById(NAME_ID)?.textContent).toBe('<Leaf>  ')
    leaf.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    const result = await inspection
    expect(result?.componentId).toBe(runtime.registry.getComponentId(instance))
    expect(result?.nodes?.map((node) => node.name)).toEqual(['Parent', 'Child', 'Leaf'])
    expect(result?.nodes?.[2]?.parentId).toBe(runtime.registry.getComponentId(childInstance))
    expect(runtime.registry.getApp('app:0')?.components.size).toBe(3)
  })

  it('does not highlight after the capture mouseover listener is removed', async () => {
    runtime = createDevtoolsRuntime()
    const { child } = mountStoppedParentTree(runtime)
    const inspection = inspectComponentInPage(runtime)

    child.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }))
    expect(document.getElementById(OVERLAY_ID)).not.toBeNull()

    cancelComponentInspection()
    await expect(inspection).resolves.toBeUndefined()
    expect(document.getElementById(OVERLAY_ID)).toBeNull()

    child.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }))
    expect(document.getElementById(OVERLAY_ID)).toBeNull()
  })

  it('keeps the highlight below the DevTools client dock', async () => {
    runtime = createDevtoolsRuntime()
    const { child } = mountStoppedParentTree(runtime)
    const showPopover = vi.fn()
    HTMLElement.prototype.showPopover = showPopover
    const inspection = inspectComponentInPage(runtime)

    child.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }))

    const overlay = document.getElementById(OVERLAY_ID)
    expect(overlay).not.toBeNull()
    expect(overlay?.hasAttribute('popover')).toBe(false)
    expect(showPopover).not.toHaveBeenCalled()

    cancelComponentInspection()
    await expect(inspection).resolves.toBeUndefined()
  })
})

function mountStoppedParentTree(runtime: DevtoolsRuntime, registerChild = true) {
  const parentEl = document.createElement('div')
  const childEl = document.createElement('span')
  parentEl.append(childEl)
  document.body.append(parentEl)

  parentEl.addEventListener('mouseover', (event) => {
    event.stopPropagation()
  })

  stubBounds(parentEl, { left: 0, top: 0, width: 200, height: 80 })
  stubBounds(childEl, { left: 8, top: 8, width: 80, height: 24 })

  const parent = {
    uid: 0,
    type: { name: 'Parent' },
    subTree: { el: parentEl },
  }
  const child = {
    parent,
    uid: 1,
    type: { name: 'Child' },
    subTree: { el: childEl },
  }

  Object.assign(parentEl, { __vueParentComponent: parent })
  Object.assign(childEl, { __vueParentComponent: child })

  runtime.dispatch({
    app: { _component: { name: 'Locator App' }, _instance: parent },
    time: 1,
    type: 'app:init',
    version: '3.5.0',
    vueTypes: {},
  })
  if (registerChild)
    runtime.dispatch({
      appId: 'app:0',
      instance: child,
      parent,
      time: 2,
      type: 'component:add',
    })

  return {
    child: childEl,
    childInstance: child,
    // A child added under an unloaded parent gets its record when it is picked.
    childId: 'app:0:1',
    parent: parentEl,
  }
}

function stubBounds(
  element: HTMLElement,
  rect: { left: number; top: number; width: number; height: number },
) {
  element.getBoundingClientRect = () =>
    ({
      ...rect,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON() {
        return rect
      },
    }) as DOMRect
}
