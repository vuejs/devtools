import type { ComponentTreeNodeSnapshot as ComponentSnapshot } from './messages'

/** @internal */
export interface ComponentFilterTerm {
  field: 'all' | 'file' | 'tag' | 'favorite'
  value: string
}

/** @internal */
export function getComponentPreferenceKey(
  component: Pick<ComponentSnapshot, 'file' | 'name'>,
): string {
  return JSON.stringify([component.file ?? '', component.name])
}

/** @internal */
export function matchesComponentFilter(
  component: ComponentSnapshot,
  term: ComponentFilterTerm,
  favoriteComponentKeys: ReadonlySet<string>,
): boolean {
  switch (term.field) {
    case 'file':
      return !!component.file?.toLowerCase().includes(term.value)
    case 'tag':
      return !!component.tags?.some(
        (tag) =>
          tag.label.toLowerCase().includes(term.value) ||
          tag.tooltip?.toLowerCase().includes(term.value),
      )
    case 'favorite':
      return favoriteComponentKeys.has(getComponentPreferenceKey(component))
    case 'all':
      return (
        component.name.toLowerCase().includes(term.value) ||
        !!component.file?.toLowerCase().includes(term.value) ||
        !!component.tags?.some((tag) => tag.label.toLowerCase().includes(term.value))
      )
  }
}
