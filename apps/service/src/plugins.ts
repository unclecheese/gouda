import type { ServerPlugin } from '@gouda/server/service.ts'
import { agentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'

export const plugins = (): ServerPlugin[] => [agentsPlugin()]
