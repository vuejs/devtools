import { expect, it } from 'vitest'
import {
  connectDevtoolsExtensionClient,
  createChromeRuntimePortDevtoolsRpcChannel,
} from '../../../packages/kit/src/rpc/channels/extension'
import { createDevtoolsRpcServer } from '../../../packages/kit/src/rpc/server'
import { createDevtoolsRuntime } from '../../../packages/kit/src/runtime/runtime'
import { createComponentTreeFixture } from '../../fixtures/runtime'
import { MockChromeRuntimePort } from '../../helpers/chrome-port'

it('preserves signed zero and literal strings across Chrome port JSON serialization', async () => {
  const panel = new MockChromeRuntimePort('panel')
  const page = new MockChromeRuntimePort('page')
  panel.postMessage = (message) => page.receive(JSON.parse(JSON.stringify(message)))
  page.postMessage = (message) => panel.receive(JSON.parse(JSON.stringify(message)))

  const runtime = createDevtoolsRuntime()
  const { app } = createComponentTreeFixture(1)
  const data = { num: 1 }
  Object.assign(app._instance, { data })
  runtime.dispatch({ type: 'app:init', app, version: '3.6.0', vueTypes: {}, time: 1 })
  const server = createDevtoolsRpcServer(runtime)
  server.attach(createChromeRuntimePortDevtoolsRpcChannel(page))
  const client = connectDevtoolsExtensionClient({
    chrome: { runtime: { connect: () => panel } },
    tabId: 1,
  })

  try {
    for (const value of [-0, 0, '-0']) {
      const result = await client.command({
        type: 'components:editState',
        appId: 'app:0',
        payload: { componentId: 'app:0:root', sectionId: 'data', path: ['num'], value },
      })
      expect(result.status).toBe(1)
      expect(Object.is(data.num, value)).toBe(true)
    }
  } finally {
    client.dispose()
    server.dispose()
    runtime.dispose()
  }
})
