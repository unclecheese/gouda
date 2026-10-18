import { z } from 'zod'
import { agentTool, ToolError, type AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { Note, NoteSummary } from '../contract/notes.ts'
import type { NoteWriter } from './store.ts'

/** A session's worktree's notes. */
export type NotesAccess = {
  list(worktreeId: string): Promise<NoteSummary[]>
  read(worktreeId: string, slug: string): Promise<Note>
  write(worktreeId: string, slug: string, body: string, writer: NoteWriter): Promise<void>
  append(worktreeId: string, slug: string, text: string, writer: NoteWriter): Promise<void>
}

export const notesTools = (notes: NotesAccess): AgentTool[] => [
  agentTool({
    name: 'notes_list',
    description: 'Notes for the current worktree (slug, title, kind, author, included).',
    input: z.object({}),
    risk: 'read',
    row: () => ({ verb: 'list', subject: 'notes' }),
    handler: async (_input, { worktreeId }) =>
      (await notes.list(worktreeId)).map(({ slug, title, kind, author, included }) => ({ slug, title, kind, author, included })),
  }),
  agentTool({
    name: 'notes_read',
    description: 'Read one note.',
    input: z.object({ slug: z.string().min(1) }),
    risk: 'read',
    row: ({ slug }) => ({ verb: 'read', subject: `note ${slug}` }),
    handler: async ({ slug }, { worktreeId }) => {
      try {
        const { title, kind, author, included, body } = await notes.read(worktreeId, slug)
        return { slug, title, kind, author, included, body }
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) throw new ToolError(`There's no note named ${slug}.`)
        throw error
      }
    },
  }),
  agentTool({
    name: 'notes_write',
    description: 'Replace a note body (creates the note if missing, attributed to Claude).',
    input: z.object({ slug: z.string().min(1), body: z.string(), title: z.string().min(1).optional() }),
    risk: 'write',
    row: ({ slug }) => ({ verb: 'wrote', subject: `note ${slug}` }),
    handler: async ({ slug, body, title }, { sessionId, worktreeId }) => {
      await notes.write(worktreeId, slug, body, { author: 'claude', originSessionId: sessionId, title })
      return { ok: true }
    },
  }),
  agentTool({
    name: 'notes_append',
    description: 'Append to a note (findings, plans, handoffs). Creates it if missing, attributed to Claude.',
    input: z.object({ slug: z.string().min(1), text: z.string() }),
    risk: 'write',
    row: ({ slug }) => ({ verb: 'appended to', subject: `note ${slug}` }),
    handler: async ({ slug, text }, { sessionId, worktreeId }) => {
      await notes.append(worktreeId, slug, text, { author: 'claude', originSessionId: sessionId })
      return { ok: true }
    },
  }),
]
