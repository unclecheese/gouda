import type { Command, CommandContext } from '@gouda/ui/palette/commands.ts'
import { requestNewNote } from './model.ts'

const hasWorktree = (ctx: CommandContext) => ctx.worktree != null

/** New note… starts an untitled note in the worktree's Context tool, as its + does. */
export function notesCommands<C extends CommandContext>(deps: { open(ctx: C): void }): Command<C>[] {
  return [
    {
      kind: 'action',
      id: 'notes.new',
      title: 'New note…',
      keywords: ['create', 'write', 'context', 'scratchpad'],
      when: hasWorktree,
      run: (ctx) => {
        requestNewNote(ctx.worktree!.id)
        deps.open(ctx)
      },
    },
  ]
}
