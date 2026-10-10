import { localSearch, type Command, type CommandContext } from '@gouda/ui/palette/commands.ts'
import type { EditorEntryKind, EditorFiles } from '../contract/editor.ts'
import type { EditorApi } from './api.ts'
import { rankFiles } from './go-to-file.ts'

export const GO_TO_FILE = 'editor.go-to-file'
export const FIND_IN_FILES = 'editor.find-in-files'
export const NEW_FILE = 'editor.new-file'
export const NEW_FOLDER = 'editor.new-folder'
export const DELETE_FILE = 'editor.delete-file'
export const RENAME_FILE = 'editor.rename-file'

const editable = (ctx: CommandContext) => ctx.worktree != null && !ctx.worktree.archivedAt

/**
 * The Editor's palette commands. Go to file lists the worktree's files once per opening and ranks
 * them over the whole path; Find in files hands the typed text to the Editor's search, or just shows
 * the search with nothing typed. New file and New folder ask for a name in the tree, beside the file
 * in front, Rename file asks for a new name for the file in front, and Delete file asks to move the
 * file in front to the Trash.
 */
export function editorCommands<C extends CommandContext>(deps: {
  api: Pick<EditorApi, 'get'>
  open(ctx: C, path: string): void
  find(ctx: C, query?: string): void
  create(ctx: C, kind: EditorEntryKind): void
  remove(ctx: C): void
  rename(ctx: C): void
}): Command<C>[] {
  return [
    {
      kind: 'search',
      id: GO_TO_FILE,
      title: 'Go to file…',
      keywords: ['open', 'quick open'],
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
      id: FIND_IN_FILES,
      title: 'Find in files…',
      keywords: ['search', 'grep'],
      placeholder: 'Find in files…',
      when: editable,
      query: async (text) => {
        const query = text.trim()
        return [{ id: query, title: query ? `Find "${query}" in files` : 'Open Search in the Editor' }]
      },
      select: (item, ctx) => deps.find(ctx, item.id || undefined),
    },
    {
      kind: 'action',
      id: NEW_FILE,
      title: 'New file…',
      keywords: ['create'],
      when: editable,
      run: (ctx) => deps.create(ctx, 'file'),
    },
    {
      kind: 'action',
      id: NEW_FOLDER,
      title: 'New folder…',
      keywords: ['create', 'directory'],
      when: editable,
      run: (ctx) => deps.create(ctx, 'folder'),
    },
    {
      kind: 'action',
      id: RENAME_FILE,
      title: 'Rename file…',
      keywords: ['move'],
      when: editable,
      run: (ctx) => deps.rename(ctx),
    },
    {
      kind: 'action',
      id: DELETE_FILE,
      title: 'Delete file',
      keywords: ['remove', 'trash'],
      when: editable,
      run: (ctx) => deps.remove(ctx),
    },
  ]
}
