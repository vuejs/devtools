// the stub is not enough here, the test mounts a real app to reach `createAppRecord`
// eslint-disable-next-line devtools/no-vue-runtime-import
import { Comment, createApp, Fragment, h, Static, Text, version } from 'vue'
import { initDevTools } from '../../src/core'
import { devtoolsAppRecords } from '../../src/ctx'

it('registers an app whose app:init was replayed by a late hook', async () => {
  const target = window as any
  expect(target.__VUE_DEVTOOLS_GLOBAL_HOOK__).toBeUndefined()

  const el = document.createElement('div')
  document.body.appendChild(el)
  const app = createApp({ name: 'Root', render: () => h('div', 'hi') })
  app.mount(el)

  // Vue's `setDevtoolsHook` queues this callback when no hook is present yet and
  // flushes the buffered events (`app:init`, `component:added`) onto the hook it
  // is handed. jsdom is excluded from that path, so replicate the callback here.
  target.__VUE_DEVTOOLS_HOOK_REPLAY__ = [(hook: any) => {
    hook.enabled = true
    hook.emit('app:init', app, version, { Fragment, Text, Comment, Static })
  }]

  initDevTools()
  await new Promise(resolve => setTimeout(resolve, 0))

  const hook = target.__VUE_DEVTOOLS_GLOBAL_HOOK__
  expect(hook.id).toBe('vue-devtools-next')
  expect(target.__VUE_DEVTOOLS_HOOK_REPLAY__).toEqual([])
  expect(hook.apps).toContain(app)
  expect(devtoolsAppRecords.value).toHaveLength(1)
})
