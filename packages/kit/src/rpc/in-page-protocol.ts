import type { DevtoolsInPageProtocol } from './types'

export type TimelinePanelProtocol = DevtoolsInPageProtocol & {
  functions: { panel: { ownsTimelinePage: (clientId: string) => boolean } }
}
