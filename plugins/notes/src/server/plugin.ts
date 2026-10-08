import { join } from 'node:path'
import type { Context } from 'hono'
import type { ContextSection } from '@gouda/plugin-agents/server/context.ts'
import type { AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import { badRequest } from '@gouda/server/http.ts'
import type { ServerPlugin, ServiceContext } from '@gouda/server/service.ts'
import type { Note, NoteLocation, NoteScope, NoteSummary } from '../contract/notes.ts'
import { notesSection } from './context.ts'
import { NotesStore, type NoteInit, type NoteWriter } from './store.ts'
import { notesTools } from './tools.ts'

const bodyOf = async (c: Context): Promise<Record<string, unknown>> => {
  const body = await c.req.json().catch(() => null)
  return body && typeof body === 'object' ? body : {}
}

export type NotesPlugin = ServerPlugin & {
  /** The worktree's included notes, as a section of what Claude is told. */
  contextSection: ContextSection
  /** Claude's tools for reading and writing the session's notes. */
  agentTools: AgentTool[]
  list(location: NoteLocation): Promise<NoteSummary[]>
  read(location: NoteLocation, slug: string): Promise<Note>
  /** Replaces a note's body. With a writer, the note becomes theirs, and is started if it doesn't exist yet. */
  write(location: NoteLocation, slug: string, body: string, writer?: NoteWriter): Promise<void>
  /** Adds a paragraph to the end of a note, starting it if it doesn't exist yet. */
  append(location: NoteLocation, slug: string, text: string, init: NoteInit): Promise<void>
  setIncluded(location: NoteLocation, slug: string, included: boolean): Promise<void>
}

export function notesPlugin(): NotesPlugin {
  let store: NotesStore | null = null
  let started: ServiceContext | null = null
  const ready = (): NotesStore => {
    if (!store) throw new Error('The notes plugin has not started.')
    return store
  }
  const locate = (scope: NoteScope, worktreeId: string): NoteLocation => {
    if (scope === 'global') return { scope }
    if (scope === 'worktree') return { scope, worktreeId }
    if (!started) throw new Error('The notes plugin has not started.')
    return { scope, projectId: started.worktrees.get(worktreeId).projectId }
  }
  const list = (location: NoteLocation) => ready().list(location)
  const read = (location: NoteLocation, slug: string) => ready().read(location, slug)
  const write = (location: NoteLocation, slug: string, body: string, writer?: NoteWriter) => ready().write(location, slug, body, writer)
  const append = (location: NoteLocation, slug: string, text: string, init: NoteInit) => ready().append(location, slug, text, init)
  return {
    id: 'notes',
    contextSection: notesSection(() => store),
    agentTools: notesTools({ locate, list, read, write, append }),
    list,
    read,
    write,
    append,
    setIncluded: (location, slug, included) => ready().setIncluded(location, slug, included),
    init(ctx) {
      const notes = new NotesStore(join(ctx.dataDir, 'notes'), (location) => ctx.events.publish('notes:changed', location))
      store = notes
      started = ctx
      const { app } = ctx

      const routes = (base: string, locate: (c: Context) => NoteLocation) => {
        app.get(base, async (c) => c.json(await notes.list(locate(c))))
        app.post(base, async (c) => {
          const location = locate(c)
          const { title, scratchpad } = await bodyOf(c)
          if (typeof title !== 'string') throw badRequest('invalid_title', 'Give the note a title.')
          if (scratchpad === true && location.scope !== 'worktree') throw badRequest('invalid_scratchpad', 'Only a worktree has a scratchpad.')
          return c.json(await notes.create(location, title, { scratchpad: scratchpad === true }), 201)
        })
        app.get(`${base}/:slug`, async (c) => c.json(await notes.read(locate(c), c.req.param('slug')!)))
        app.patch(`${base}/:slug`, async (c) => {
          const location = locate(c)
          const { body } = await bodyOf(c)
          if (typeof body !== 'string') throw badRequest('invalid_body', 'A note body is text.')
          await notes.write(location, c.req.param('slug')!, body)
          return c.body(null, 204)
        })
        app.post(`${base}/:slug/title`, async (c) => {
          const location = locate(c)
          const { title } = await bodyOf(c)
          if (typeof title !== 'string' || !title.trim()) throw badRequest('invalid_title', 'Give the note a title.')
          await notes.setTitle(location, c.req.param('slug')!, title.trim())
          return c.body(null, 204)
        })
        app.post(`${base}/:slug/included`, async (c) => {
          const location = locate(c)
          const { included } = await bodyOf(c)
          if (typeof included !== 'boolean') throw badRequest('invalid_included', 'Say whether the note is included.')
          await notes.setIncluded(location, c.req.param('slug')!, included)
          return c.body(null, 204)
        })
        app.delete(`${base}/:slug`, async (c) => {
          await notes.remove(locate(c), c.req.param('slug')!)
          return c.body(null, 204)
        })
      }

      routes('/v1/worktrees/:id/notes', (c) => ({ scope: 'worktree', worktreeId: ctx.worktrees.get(c.req.param('id')!).id }))
      routes('/v1/projects/:id/notes', (c) => ({ scope: 'project', projectId: ctx.projects.get(c.req.param('id')!).id }))
      routes('/v1/notes', () => ({ scope: 'global' }))

      ctx.onDelete((worktree) => notes.clear({ scope: 'worktree', worktreeId: worktree.id }))
      ctx.onRemoveProject((project) => notes.clear({ scope: 'project', projectId: project.id }))
    },
  }
}
