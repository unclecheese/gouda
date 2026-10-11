import { z } from 'zod'
import { agentTool, ToolError, type AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { DevServerBy, DevServers } from './dev-servers.ts'

const STATUS_TAIL = 30
const LOGS_TAIL = 200

const ROWS = {
  status: { verb: 'checked', subject: 'the dev server' },
  start: { verb: 'started', subject: 'the dev server', action: 'start' },
  restart: { verb: 'restarted', subject: 'the dev server', action: 'restart' },
  logs: { verb: 'read', subject: 'the dev server logs' },
} as const

/** Claude's tool for its worktree's dev server. `servers` is null until the terminal plugin inits. */
export const devServerTools = (servers: () => DevServers | null): AgentTool[] => [
  agentTool({
    name: 'dev_server',
    description:
      "This worktree's dev server: its state (stopped, starting, ready, failed or crashed), URL, port and the end of its output. " +
      '`start` starts it if it isn\'t running and waits until it answers; `restart` stops it and starts it again; `logs` reads more of its output. ' +
      'Defaults to `status`. Open the URL with a browser tool to check your work.',
    input: z.object({ action: z.enum(['status', 'start', 'restart', 'logs']).optional() }),
    risk: 'write',
    row: ({ action = 'status' }) => ROWS[action],
    handler: async ({ action = 'status' }, { worktreeId, sessionId, origin }) => {
      const devServers = servers()
      if (!devServers) throw new ToolError('The dev server is not available yet.')
      if (!devServers.configured(worktreeId)) throw new ToolError('This project has no dev server command. Ask the user to set one in Project settings.')
      const by: DevServerBy = origin?.kind === 'workflow' ? { kind: 'run', runId: origin.runId } : { kind: 'agent', sessionId }
      let status
      try {
        status = action === 'start' ? await devServers.ensure(worktreeId, { by }) : action === 'restart' ? await devServers.restart(worktreeId, { by }) : devServers.status(worktreeId)
      } catch (error) {
        if (error instanceof HttpError) throw new ToolError(error.message)
        throw error
      }
      const { state, url, port, exitCode, error } = status
      return { state, url, port, exitCode, error: error?.split('\n\n')[0] ?? null, logs: devServers.logs(worktreeId, action === 'logs' ? LOGS_TAIL : STATUS_TAIL) }
    },
  }),
]
