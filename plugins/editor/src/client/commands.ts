import { localSearch, type Command, type CommandContext } from '@gouda/ui/palette/commands.ts'
import type { EditorFiles } from '../contract/editor.ts'
import type { EditorApi } from './api.ts'
import { rankFiles } from './go-to-file.ts'

export const GO_TO_FILE = 'editor.go-to-file'

const editable = (ctx: CommandContext) => ctx.worktree != null && !ctx.worktree.archivedAt

/**
 * The Editor's palette commands. Go to file lists the worktree's files once per opening and ranks
 * them over the whole path; Find in files hands the typed text to the Editor's search, or just shows
 * the search with nothing typed.
 */
export function editorCommands<C extends CommandContext>(deps: {
  api: Pick<EditorApi, 'get'>
  open(ctx: C, path: string): void
  find(ctx: C, query?: string): void
}): Command<C>[] {
  return [
    {
      kind: 'search',
      id: GO_TO_FILE,
      title: 'Go to file…',
      keywords: ['open', 'quick open'],
      shortcut: '⌘P',
      placeholder: 'Go to file…',
      when: editable,
      query: localSearch(
        (ctx) => deps.api.get<EditorFiles>(`/v1/worktrees/${ctx.worktree!.id}/editor/files`).then((r) => r.files),
        (files, text) =>
          rankFiles(files, text).map((path) => {
            const slash = path.lastIndexOf('/')
            return { id: path, title: path.slice(slash + 1), subtitle: slash >= 0 ? path.slice(0, slash) : undefined }
          }),
      ),
      select: (item, ctx) => deps.open(ctx, item.id),
    },
    {
      kind: 'search',
      id: 'editor.find-in-files',
      title: 'Find in files…',
      keywords: ['search', 'grep'],
      shortcut: '⌘⇧F',
      placeholder: 'Find in files…',
      when: editable,
      query: async (text) => {
        const query = text.trim()
        return [{ id: query, title: query ? `Find "${query}" in files` : 'Open Search in the Editor' }]
      },
      select: (item, ctx) => deps.find(ctx, item.id || undefined),
    },
  ]
}
