import type { Command, CommandContext } from '@gouda/ui/palette/commands.ts'

export const OPEN_PULL_REQUEST = 'github.open-pull-request'

/** The GitHub palette commands. Open pull request shows only when the worktree has one linked. */
export function githubCommands<C extends CommandContext>(deps: { linked(ctx: C): boolean; open(ctx: C): void }): Command<C>[] {
  return [
    {
      kind: 'action',
      id: OPEN_PULL_REQUEST,
      title: 'Open pull request',
      keywords: ['tool', 'pr', 'review', 'checks'],
      shortcut: '⌘⇧R',
      when: (ctx) => ctx.worktree != null && deps.linked(ctx),
      run: (ctx) => deps.open(ctx),
    },
  ]
}
