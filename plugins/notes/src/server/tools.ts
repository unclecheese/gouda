import { z } from 'zod'
import { agentTool, ToolError, type AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { Note, NoteLocation, NoteScope, NoteSummary } from '../contract/notes.ts'

export type NotesAccess = {
  /** Where a session's notes of a scope live, from its worktree. */
  locate(scope: NoteScope, worktreeId: string): NoteLocation
  list(location: NoteLocation): Promise<NoteSummary[]>
  read(location: NoteLocation, slug: string): Promise<Note>
}

const scope = z.enum(['worktree', 'project', 'global']).optional().describe("Whose notes: this worktree's (the default), its project's, or global ones.")

export const notesTools = (notes: NotesAccess): AgentTool[] => [
  agentTool({
    name: 'notes_list',
    description: 'Notes for the current worktree (slug, title, kind, author, included).',
    input: z.object({ scope }),
    risk: 'read',
    row: ({ scope = 'worktree' }) => ({ verb: 'list', subject: `${scope} notes` }),
    handler: async ({ scope = 'worktree' }, { worktreeId }) =>
      (await notes.list(notes.locate(scope, worktreeId))).map(({ slug, title, kind, author, included }) => ({ slug, title, kind, author, included })),
  }),
  agentTool({
    name: 'notes_read',
    description: 'Read one note.',
    input: z.object({ slug: z.string().min(1), scope }),
    risk: 'read',
    row: ({ slug }) => ({ verb: 'read', subject: `note ${slug}` }),
    handler: async ({ slug, scope = 'worktree' }, { worktreeId }) => {
      try {
        const { title, kind, author, included, body } = await notes.read(notes.locate(scope, worktreeId), slug)
        return { slug, title, kind, author, included, body }
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) throw new ToolError(`There's no ${scope} note named ${slug}.`)
        throw error
      }
    },
  }),
]
