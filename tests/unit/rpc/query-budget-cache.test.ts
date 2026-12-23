import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDevtoolsRpcClient } from '../../../packages/kit/src/rpc/client'
import { createDevtoolsRpcServer } from '../../../packages/kit/src/rpc/server'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createRpcChannelPair } from '../../helpers/rpc-channel'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('RPC query budget serialization', () => {
  it('skips duplicate budget measurement for pre-budgeted replies while rejecting oversized unbudgeted replies', async () => {
    const runtime = createDevtoolsRuntime({
      budget: { transport: { maxMessageBytes: 64 * 1024 } },
    })
    const state: Record<string, string> = {}
    for (let i = 0; i < 40; i++) state[`k${i}`] = 'a'.repeat(500)
    const root = { uid: 0, type: { name: 'Root' }, setupState: state, subTree: {} }
    runtime.dispatch({
      type: 'app:init',
      app: { _component: { name: 'App' }, _instance: root },
      version: '3.5.0',
      vueTypes: {},
      time: 1,
    })
    runtime.registerQuery('test:oversized', () => ({ payload: 'x'.repeat(80 * 1024) }))

    const server = createDevtoolsRpcServer(runtime)
    const [clientChannel, serverChannel] = createRpcChannelPair()
    server.attach(serverChannel)
    const client = createDevtoolsRpcClient({ channel: clientChannel })

    const stringifySpy = vi.spyOn(JSON, 'stringify')
    const page = await client.query({
      type: 'components:stateSnapshot',
      appId: 'app:0',
      payload: {
        componentId: 'app:0:root',
        page: 1,
        pageSize: 40,
        includeReactivityGraph: false,
      },
    })
    expect(page?.sections[0]?.entries.length).toBe(40)
    // 1 call for page target key + 1 call inside StatePages.read (none in server.ts).
    expect(stringifySpy).toHaveBeenCalledTimes(2)

    await expect(client.queryCustom({ type: 'test:oversized' })).rejects.toThrow(
      /exceeds maxMessageBytes/,
    )

    client.dispose()
    server.dispose()
    runtime.dispose()
  })
})
