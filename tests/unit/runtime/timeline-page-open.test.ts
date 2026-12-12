import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  installDevtoolsHook,
  type InstalledDevtoolsHook,
} from '../../../packages/kit/src/hook/install'
import {
  createDevtoolsRuntime,
  type DevtoolsRuntime,
} from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../../fixtures'

let runtime: DevtoolsRuntime
let installed: InstalledDevtoolsHook
let fixture: ReturnType<typeof createComponentTreeFixture>
const recorded = vi.fn()

beforeEach(() => {
  recorded.mockClear()
  runtime = createDevtoolsRuntime()
  installed = installDevtoolsHook({ runtime, target: {} })
  fixture = createComponentTreeFixture(2)
  installed.hook.emit('app:init', fixture.app, '3.5.0', {})
  runtime.subscribe('timeline:eventAdded', (event) => {
    if (event.layerId === 'performance') recorded()
  })
})

afterEach(() => {
  installed.dispose()
  runtime.dispose()
})

function setPageOpen(clientId: string, revision: number, open: boolean) {
  return runtime.command({ type: 'timeline:setPageOpen', payload: { clientId, revision, open } })
}

function measure(instance: object = fixture.instances[1]!, phase = 'render') {
  recorded.mockClear()
  installed.hook.emit('perf:start', fixture.app, 1, instance, phase, 1)
  installed.hook.emit('perf:end', fixture.app, 1, instance, phase, 2)
  return recorded.mock.calls.length
}

describe('component events follow the Timeline page', () => {
  it('skips registration while closed and still delivers raw emits', async () => {
    const instance = fixture.instances[1]!
    const send = () => installed.hook.emit('component:emit', fixture.app, instance, 'change', [])
    const raw = vi.fn()
    const events = vi.fn()
    runtime.subscribe('component:emit', raw)
    runtime.subscribe('timeline:eventAdded', events)
    const ensure = vi.spyOn(runtime.registry, 'ensureComponentFromInstance')

    send()
    expect(ensure).not.toHaveBeenCalled()
    expect(events).not.toHaveBeenCalled()
    await setPageOpen('a', 1, true)
    await setPageOpen('b', 2, true)
    await setPageOpen('b', 1, false)
    await setPageOpen('a', 2, false)
    send()
    expect(ensure).toHaveBeenCalledExactlyOnceWith(instance)
    expect(events).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ layerId: 'component-event', title: 'change' }),
    )

    await setPageOpen('b', 3, false)
    send()
    expect(ensure).toHaveBeenCalledOnce()
    expect(events).toHaveBeenCalledOnce()
    expect(raw).toHaveBeenCalledTimes(3)
    expect(runtime.performance.snapshot().droppedEvents).toBe(0)
  })

  it('keeps plugin events independent of page visibility', async () => {
    const events = vi.fn()
    runtime.subscribe('timeline:eventAdded', events)
    await runtime.command({
      type: 'timeline:addEvent',
      payload: {
        pluginId: 'custom',
        options: { layerId: 'custom', event: { time: 1, title: 'change' } },
      },
    })
    expect(events).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ layerId: 'custom', title: 'change' }),
    )
  })
})

describe('performance recording follows the Timeline page', () => {
  it('records only while the page is open', async () => {
    const received = vi.fn()
    runtime.subscribe('perf:start', received)
    expect(measure()).toBe(0)
    expect(received).not.toHaveBeenCalled()

    await setPageOpen('a', 1, true)
    expect(measure()).toBe(2)

    await setPageOpen('a', 2, false)
    expect(measure()).toBe(0)
  })

  it('ignores a stale report that arrives after a newer one', async () => {
    await setPageOpen('a', 2, true)
    await setPageOpen('a', 1, false)
    expect(measure()).toBe(2)
  })

  it('keeps recording while any client has the page open', async () => {
    await setPageOpen('a', 1, true)
    await setPageOpen('b', 1, true)
    await setPageOpen('a', 2, false)
    expect(measure()).toBe(2)
    await setPageOpen('b', 2, false)
    expect(measure()).toBe(0)
  })

  it('forgets clients once all disconnect, but not on a backpressure pause', async () => {
    await setPageOpen('a', 1, true)
    runtime.setCollectionActive(false, 1)
    runtime.setCollectionActive(true, 1)
    expect(measure()).toBe(2)

    runtime.setCollectionActive(false, 0)
    runtime.setCollectionActive(true, 1)
    expect(measure()).toBe(0)
    // A reconnected client reports again.
    await setPageOpen('a', 2, true)
    expect(measure()).toBe(2)
  })

  it('still measures for update highlighting without filling the Timeline', async () => {
    const received = vi.fn()
    runtime.subscribe('perf:end', received)
    await runtime.command({ type: 'components:setHighlightUpdates', payload: { enabled: true } })
    expect(measure(undefined, 'patch')).toBe(0)
    expect(received).toHaveBeenCalledOnce()
  })

  it('still detects Vapor updates', () => {
    const updated = vi.fn()
    runtime.subscribe('component:update', updated)
    const instance = Object.assign(fixture.instances[1]!, { vapor: true, isMounted: true })
    expect(measure(instance, 'renderEffect')).toBe(0)
    expect(updated).toHaveBeenCalledOnce()
  })

  it('rejects an invalid report', async () => {
    await expect(
      runtime.command({ type: 'timeline:setPageOpen', payload: { open: true } } as never),
    ).resolves.toMatchObject({ status: 0 })
  })
})
