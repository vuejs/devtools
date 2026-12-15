import { expect, it } from 'vitest'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../../fixtures'

it('reads only requested fields while preserving page versions and legacy inspection', async () => {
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
    expect(reads).toBe(0)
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
