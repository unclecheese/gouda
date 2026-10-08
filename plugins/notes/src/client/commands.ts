import type { Command, CommandContext } from '@gouda/ui/palette/commands.ts'
import { requestNewNote } from './model.ts'

export const OPEN_NOTES = 'notes.open'

const hasWorktree = (ctx: CommandContext) => ctx.worktree != null

/** The Notes palette commands. New note… starts an untitled worktree note in the Notes tool, as its + does. */
export function notesCommands<C extends CommandContext>(deps: { open(ctx: C): void }): Command<C>[] {
  return [
    {
      kind: 'action',
      id: OPEN_NOTES,
      title: 'Open notes',
      keywords: ['tool', 'scratchpad'],
      shortcut: '⌘⇧D',
      when: hasWorktree,
      run: (ctx) => deps.open(ctx),
    },
    {
      kind: 'action',
      id: 'notes.new',
      title: 'New note…',
      keywords: ['create', 'write'],
      when: hasWorktree,
      run: (ctx) => {
        requestNewNote(ctx.worktree!.id)
        deps.open(ctx)
      },
    },
  ]
}
