// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('timeline DOM listener lifecycle', () => {
  it('attaches mouse and keyboard listeners only while a timeline page is open', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const runtime = createDevtoolsRuntime()

    expect(addSpy).not.toHaveBeenCalled()

    await runtime.command({
      type: 'timeline:setPageOpen',
      payload: { clientId: 'c1', revision: 1, open: true },
    })
    expect(addSpy).toHaveBeenCalledTimes(7)

    await runtime.command({
      type: 'timeline:setPageOpen',
      payload: { clientId: 'c1', revision: 2, open: false },
    })
    expect(removeSpy).toHaveBeenCalledTimes(7)

    runtime.dispose()
  })
})
