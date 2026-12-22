import { expect, it } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../../fixtures'

it('previews small pages once while preserving page versions and legacy inspection', async () => {
  const runtime = createDevtoolsRuntime()
  const { app } = createComponentTreeFixture(1)
  let reads = 0
  Object.assign(app._instance, {
    props: {
      first: 1,
      get second() {
        reads++
        return 2
      },
    },
  })
  runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
  const page = (index: number, snapshotId?: string) =>
    runtime.query({
      type: 'components:stateSnapshot',
      appId: 'app:0',
      payload: { componentId: 'app:0:root', page: index, pageSize: 1, snapshotId },
    })
  try {
    const first = await page(1)
    expect(first?.version).toBe(1)
    expect(first?.sections[0]?.entries[0]?.key).toBe('first')
    expect(reads).toBe(1)
    const second = await page(2, first!.snapshotId)
    expect(second?.version).toBe(first?.version)
    expect(second?.sections[0]?.entries[0]?.key).toBe('second')
    expect(reads).toBe(1)

    let visits = 0
    runtime.setPluginHookRunner(async (key, payload) => {
      if (key !== 'inspectComponent') return
      visits++
      const { instanceData } = payload as { instanceData: { state: unknown[] } }
      expect(instanceData.state).toHaveLength(2)
      instanceData.state.push({ type: 'extra', key: 'plugin', value: 3 })
    })
    const inspected = await page(1)
    expect(inspected?.pagination?.total).toBe(3)
    await page(2, inspected!.snapshotId)
    const last = await page(3, inspected!.snapshotId)
    expect(last?.sections[0]?.entries[0]?.key).toBe('plugin')
    expect(visits).toBe(1)
    expect(reads).toBe(2)
  } finally {
    runtime.dispose()
  }
})

it.each(['change', 'delete', 'inspect', 'default', 'beyond'])(
  'keeps the initial preview across updates and reads later fields on demand (%s)',
  async (mode) => {
    const runtime = createDevtoolsRuntime()
    const { app } = createComponentTreeFixture(1)
    const props: Record<string, unknown> = { first: 0, second: { nested: 1 } }
    let laterReads = 0
    if (mode === 'default' || mode === 'beyond') {
      for (let i = 3; i <= 50; i++) props['field' + i] = i
      Object.defineProperty(props, 'field51', {
        enumerable: true,
        get() {
          laterReads++
          return props.second
        },
      })
    }
    Object.assign(app._instance, { props })
    const appId = 'app:0'
    runtime.dispatch({ type: 'app:init', app, version: '3.5.0', vueTypes: {}, time: 1 })
    if (mode === 'inspect')
      runtime.setPluginHookRunner(
        async () => {},
        (key) => key === 'inspectComponent',
      )
    const pageSize = mode === 'default' ? undefined : mode === 'beyond' ? 25 : 1
    const read = (page: number, snapshotId?: string) =>
      runtime.query({
        type: 'components:stateSnapshot',
        appId,
        payload: { componentId: 'app:0:root', page, pageSize, snapshotId },
      })
    try {
      const one = await read(1)
      const snapshotId = one!.snapshotId!
      if (mode === 'beyond') await read(2, snapshotId)
      expect(laterReads).toBe(0)
      if (mode === 'delete') delete props.second
      else props.second = 2
      runtime.dispatch({ type: 'component:update', appId, instance: app._instance, time: 2 })
      await runtime.scheduler.flush()
      const next = await read(mode === 'beyond' ? 3 : 2, snapshotId)
      expect(next!.version).toBe(one!.version)
      expect(next!.snapshotId).toBe(snapshotId)
      const entry = next!.sections[0]!.entries[0]!
      if (mode === 'default' || mode === 'beyond') {
        expect(entry.value).toEqual({ kind: 'number', value: 2 })
        expect(laterReads).toBe(1)
      } else {
        expect(entry).toMatchObject({
          key: 'second',
          value: {
            kind: 'object',
            preview: [{ key: 'nested', value: { kind: 'number', value: 1 } }],
          },
        })
      }
    } finally {
      runtime.dispose()
    }
  },
)
