import type { Command, CommandContext } from '@gouda/ui/palette/commands.ts'

export const OPEN_PULL_REQUEST = 'github.open-pull-request'
export const CREATE_PULL_REQUEST = 'github.create-pull-request'

/**
 * The GitHub palette commands. Open pull request shows only when the worktree has one linked, and
 * Create pull request… only when it could open one.
 */
export function githubCommands<C extends CommandContext>(deps: {
  linked(ctx: C): boolean
  open(ctx: C): void
  canCreate(ctx: C): boolean
  create(ctx: C): void
}): Command<C>[] {
  return [
    {
      kind: 'action',
      id: OPEN_PULL_REQUEST,
      title: 'Open pull request',
      keywords: ['tool', 'pr', 'review', 'checks'],
      when: (ctx) => ctx.worktree != null && deps.linked(ctx),
      run: (ctx) => deps.open(ctx),
    },
    {
      kind: 'action',
      id: CREATE_PULL_REQUEST,
      title: 'Create pull request…',
      keywords: ['pr', 'push', 'open'],
      when: (ctx) => ctx.worktree != null && deps.canCreate(ctx),
      run: (ctx) => deps.create(ctx),
    },
  ]
}
