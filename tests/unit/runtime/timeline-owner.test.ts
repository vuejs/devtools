// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DevtoolsKit } from '../../../packages/kit/src/kit'
import type { DevtoolsHookTarget } from '../../../packages/kit/src/hook'
import { createDevtoolsKit } from '../../../packages/kit/src/kit'

describe('Timeline listener ownership', () => {
  const kits: DevtoolsKit[] = []

  afterEach(async () => {
    await Promise.all(kits.map((kit) => Promise.resolve(kit.dispose())))
    kits.splice(0, kits.length)
  })

  it('only records mouse and keyboard events while the Timeline page is open', async () => {
    const kit = createDevtoolsKit({ target: { name: 'Fixture' } })
    kits.push(kit)
    const { runtime } = kit
    runtime.setCollectionActive(true, 1)
    const layers: string[] = []
    runtime.subscribe('timeline:eventAdded', (event) => layers.push(event.layerId))
    const send = () => {
      window.dispatchEvent(new MouseEvent('click'))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    }

    send()
    expect(layers).toEqual([])
    await runtime.command({
      type: 'timeline:setPageOpen',
      payload: { clientId: 'inputs', revision: 1, open: true },
    })
    send()
    expect(layers).toEqual(['mouse', 'keyboard'])
    await runtime.command({
      type: 'timeline:setPageOpen',
      payload: { clientId: 'inputs', revision: 2, open: false },
    })
    send()
    expect(layers).toEqual(['mouse', 'keyboard'])
  })

  it('disposes the previous owner and records keyboard events once', async () => {
    const target = window as Window & DevtoolsHookTarget
    const first = createDevtoolsKit({
      clientName: 'fixture-owner',
      target: { name: 'Fixture' },
      hook: { target },
    })
    kits.push(first)
    first.install()
    const staleDispatch = vi.spyOn(first.runtime, 'dispatch')

    const second = createDevtoolsKit({
      clientName: 'fixture-owner',
      target: { name: 'Fixture' },
      hook: { target },
    })
    kits.push(second)
    second.install()
    second.runtime.setCollectionActive(true, 1)
    const events: string[] = []
    second.runtime.subscribe('timeline:eventAdded', (event) => {
      if (event.layerId === 'keyboard') events.push(event.title)
    })

    await second.runtime.command({
      type: 'timeline:setPageOpen',
      payload: { clientId: 'owner', revision: 1, open: true },
    })
    target.__VUE_DEVTOOLS_GLOBAL_HOOK__?.emit('app:unmount', {})
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    window.dispatchEvent(new KeyboardEvent('keypress', { key: 'a' }))
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'a' }))

    expect(staleDispatch).not.toHaveBeenCalled()
    expect(events).toEqual(['a', 'a', 'a'])
  })
})
