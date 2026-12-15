import type { DevtoolsRuntime, RuntimeDomainEvent, RuntimeQuery } from '../runtime'

// One broadcast serves every connected panel. Remember the union of their
// state reads, including requests still waiting for plugin hooks.
export function createComponentEventFilter(runtime: DevtoolsRuntime) {
  let inspected = new WeakSet<object>()
  return {
    observe(query: RuntimeQuery) {
      if (query.type !== 'components:stateSnapshot') return
      const id = (query.payload as { componentId?: unknown } | undefined)?.componentId
      if (typeof id !== 'string') return
      const record = runtime.registry.getComponent(id, query.appId)
      if (record) inspected.add(record.instance)
    },

    clear() {
      inspected = new WeakSet()
    },

    accepts(event: RuntimeDomainEvent): boolean {
      if (event.type === 'components:stateInvalidated' && event.reason === 'update') {
        const record = runtime.registry.getComponent(event.componentId, event.appId)
        return !!record && inspected.has(record.instance)
      }
      if (event.type === 'components:treePatched') {
        // Keep mixed batches intact, including their original ordering and timestamps.
        for (const patch of event.patches) {
          if (patch.op !== 'update') return true
          for (const key in patch.changes) if (key !== 'updatedAt') return true
        }
        return false
      }
      return true
    },
  }
}
