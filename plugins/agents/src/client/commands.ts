import type { Command, CommandContext } from '@gouda/ui/palette/commands.ts'
import type { AgentsApi } from './api.ts'
import { sendContext } from './contextSync.ts'

export const OPEN_CONTEXT = 'agents.open-context'

/** The agents' palette commands. Send context goes to the session on screen, so it's hidden without one. */
export function agentCommands<C extends CommandContext>(deps: {
  api: Pick<AgentsApi, 'post'>
  openContext(ctx: C): void
  notify(message: string): void
}): Command<C>[] {
  return [
    {
      kind: 'action',
      id: 'agents.send-context',
      title: 'Send context',
      keywords: ['claude', 'sections'],
      when: (ctx) => ctx.session != null && ctx.session.closedAt == null,
      run: async (ctx) => deps.notify(await sendContext(deps.api, ctx.session!.id)),
    },
    {
      kind: 'action',
      id: OPEN_CONTEXT,
      title: 'Open Context',
      keywords: ['tool', 'claude'],
      shortcut: '⌘⇧X',
      when: (ctx) => ctx.worktree != null,
      run: (ctx) => deps.openContext(ctx),
    },
  ]
}
