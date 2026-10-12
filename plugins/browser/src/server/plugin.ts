import type { AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import type { DevServers } from '@gouda/plugin-terminal/server/dev-servers.ts'
import type { Session } from '@gouda/protocol/domain.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import { browserTools, type BrowserToolServices } from './agent-tools.ts'
import { BrowserPool, type Launch } from './pool.ts'
import { originOf } from './url-policy.ts'

export type BrowserPluginOptions = {
  /** The terminal plugin's dev servers, which `browser_open` opens paths on. */
  devServers: () => DevServers | null
  /** Replaces starting Chrome through playwright-core, for tests. */
  launch?: Launch
  /** How long an unused session's browser stays open, for tests. */
  idleMs?: number
}

export type BrowserPlugin = ServerPlugin & {
  /** Claude's browser tools. */
  agentTools: AgentTool[]
}

const chromium: Launch = async (options) => (await import('playwright-core')).chromium.launch(options)

export function browserPlugin(options: BrowserPluginOptions): BrowserPlugin {
  let services: BrowserToolServices | null = null
  return {
    id: 'browser',
    agentTools: browserTools(() => services),
    init(ctx) {
      const pool = new BrowserPool({
        launch: options.launch ?? chromium,
        browserPath: () => ctx.settings.get().browserPath,
        devOrigin: (worktreeId) => originOf(options.devServers()?.status(worktreeId).url ?? null),
        idleMs: options.idleMs,
      })
      services = {
        pool,
        get devServers() {
          return options.devServers()
        },
      }
      const stopHearing = ctx.events.subscribe((channel, payload) => {
        if (channel === 'agents:session' && (payload as Session).closedAt != null) void pool.release((payload as Session).id)
      })
      ctx.onArchive((worktree) => pool.releaseWorktree(worktree.id))
      ctx.onDelete((worktree) => pool.releaseWorktree(worktree.id))
      ctx.onClose(async () => {
        stopHearing()
        services = null
        await pool.close()
      })
    },
  }
}
