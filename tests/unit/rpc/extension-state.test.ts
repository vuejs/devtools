import { expect, it } from 'vitest'
import { formatEditText, parseEditText } from '../../../packages/kit/src/codec/edit'
import { createDevtoolsKit } from '../../../packages/kit/src/kit'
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

it('preserves unchanged inspector edits across Chrome port JSON serialization', async () => {
  const panel = new MockChromeRuntimePort('panel')
  const page = new MockChromeRuntimePort('page')
  panel.postMessage = (message) => page.receive(JSON.parse(JSON.stringify(message)))
  page.postMessage = (message) => panel.receive(JSON.parse(JSON.stringify(message)))

  const kit = createDevtoolsKit({
    target: { name: 'Inspector state edit' },
    hook: { install: false },
  })
  kit.install()
  kit.runtime.setCollectionActive(true, 1)
  const { app } = createComponentTreeFixture(1)
  const store: { num: number | string } = { num: -0 }
  kit.runtime.dispatch({ type: 'app:init', app, version: '3.6.0', vueTypes: {}, time: 1 })
  const server = createDevtoolsRpcServer(kit.runtime)
  server.attach(createChromeRuntimePortDevtoolsRpcChannel(page))
  const client = connectDevtoolsExtensionClient({
    chrome: { runtime: { connect: () => panel } },
    tabId: 1,
  })

  try {
    await kit.plugins.register({ id: 'plugin:store', app }, (api) => {
      api.addInspector({ id: 'store', label: 'Store' })
      api.on.getInspectorState((payload) => {
        payload.state = { state: [{ key: 'num', value: store.num, editable: true }] }
      })
      api.on.editInspectorState((payload) => {
        payload.set?.(store, payload.path, payload.state.value)
      })
    })

    for (const expected of [-0, 0, '-0']) {
      store.num = expected
      const snapshot = await client.query({
        type: 'inspectors:stateSnapshot',
        appId: 'app:0',
        payload: { inspectorId: 'store', nodeId: 'root' },
      })
      const entry = snapshot?.sections.find((section) => section.id === 'state')?.entries[0]
      expect(entry).toBeDefined()
      const value = parseEditText(entry!.value, formatEditText(entry!.value))
      expect(Object.is(value, expected)).toBe(true)

      const result = await client.command({
        type: 'inspectors:editState',
        appId: 'app:0',
        payload: {
          inspectorId: 'store',
          nodeId: 'root',
          sectionId: 'state',
          path: ['num'],
          value,
        },
      })
      expect(result.status).toBe(1)
      expect(Object.is(store.num, expected)).toBe(true)
    }
  } finally {
    client.dispose()
    server.dispose()
    await kit.dispose()
  }
})
