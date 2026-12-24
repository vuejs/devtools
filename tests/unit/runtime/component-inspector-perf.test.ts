// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cancelComponentInspection,
  getComponentRecordBounds,
  inspectComponentInPage,
} from '../../../packages/kit/src/runtime/component-inspector'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'

afterEach(() => {
  cancelComponentInspection()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('component inspector hover and bounds performance', () => {
  it('deduplicates same-frame same-component hover bounds reads', async () => {
    const runtime = createDevtoolsRuntime()
    const rootEl = document.createElement('div')
    const a = document.createElement('span')
    const b = document.createElement('span')
    rootEl.append(a, b)
    document.body.append(rootEl)

    const getRect = vi.fn(
      () =>
        ({
          left: 10,
          top: 20,
          width: 100,
          height: 40,
          right: 110,
          bottom: 60,
          x: 10,
          y: 20,
          toJSON: () => ({}),
        }) as DOMRect,
    )
    rootEl.getBoundingClientRect = getRect

    const rootInstance = { uid: 0, type: { name: 'Root' }, subTree: { el: rootEl } }
    Object.assign(rootEl, { __vueParentComponent: rootInstance })
    runtime.dispatch({
      type: 'app:init',
      app: { _component: { name: 'App' }, _instance: rootInstance },
      version: '3.5.0',
      vueTypes: {},
      time: 1,
    })

    const inspection = inspectComponentInPage(runtime)
    a.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    b.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    a.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    expect(getRect).toHaveBeenCalledTimes(1)

    cancelComponentInspection()
    await inspection
    runtime.dispose()
  })

  it('samples huge Fragment bounds without overflowing the stack', () => {
    let rectCalls = 0
    const children = Array.from({ length: 1_000 }, (_, i) => {
      const el = document.createElement('span')
      el.getBoundingClientRect = () => {
        rectCalls++
        return {
          left: i,
          top: 0,
          width: 10,
          height: 10,
          right: i + 10,
          bottom: 10,
          x: i,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect
      }
      return { el }
    })

    const bounds = getComponentRecordBounds({
      instance: { subTree: { children } },
    } as never)
    expect(rectCalls).toBe(128)
    expect(bounds).toEqual({ left: 0, top: 0, width: 1009, height: 10 })
  })
})
