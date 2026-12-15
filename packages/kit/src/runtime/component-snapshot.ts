import type { ComponentRecord, ComponentSnapshot } from './registry'

// Byte estimates omit the count so they never need to walk the live subtree.
export function createComponentSnapshot(
  record: ComponentRecord,
  childCount?: number,
): ComponentSnapshot {
  return {
    id: record.id,
    appId: record.appId,
    parentId: record.parentId,
    name: record.name,
    file: record.file,
    renderKey: record.renderKey,
    inactive: record.inactive,
    isFragment: record.isFragment,
    tags: record.tags,
    domOrder: record.domOrder,
    consoleId: record.consoleId,
    autoOpen: record.autoOpen,
    updatedAt: record.updatedAt,
    childCount,
  }
}
