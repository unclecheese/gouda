import type { ServerPlugin } from '@gouda/server/service.ts'
import { agentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import { changesPlugin } from '@gouda/plugin-changes/server/plugin.ts'
import { dockerPlugin } from '@gouda/plugin-docker/server/plugin.ts'
import { githubPlugin } from '@gouda/plugin-github/server/plugin.ts'
import { terminalPlugin } from '@gouda/plugin-terminal/server/plugin.ts'

export const plugins = (): ServerPlugin[] => [agentsPlugin(), changesPlugin(), terminalPlugin(), githubPlugin(), dockerPlugin()]
