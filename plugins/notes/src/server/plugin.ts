import { join } from 'node:path'
import type { Context } from 'hono'
import { badRequest } from '@gouda/server/http.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { NoteLocation } from '../contract/notes.ts'
import { NotesStore } from './store.ts'

const bodyOf = async (c: Context): Promise<Record<string, unknown>> => {
  const body = await c.req.json().catch(() => null)
  return body && typeof body === 'object' ? body : {}
}

export function notesPlugin(): ServerPlugin {
  return {
    id: 'notes',
    init(ctx) {
      const store = new NotesStore(join(ctx.dataDir, 'notes'), (location) => ctx.events.publish('notes:changed', location))
      const { app } = ctx

      const routes = (base: string, locate: (c: Context) => NoteLocation) => {
        app.get(base, async (c) => c.json(await store.list(locate(c))))
        app.post(base, async (c) => {
          const location = locate(c)
          const { title, scratchpad } = await bodyOf(c)
          if (typeof title !== 'string') throw badRequest('invalid_title', 'Give the note a title.')
          if (scratchpad === true && location.scope !== 'worktree') throw badRequest('invalid_scratchpad', 'Only a worktree has a scratchpad.')
          return c.json(await store.create(location, title, { scratchpad: scratchpad === true }), 201)
        })
        app.get(`${base}/:slug`, async (c) => c.json(await store.read(locate(c), c.req.param('slug')!)))
        app.patch(`${base}/:slug`, async (c) => {
          const location = locate(c)
          const { body } = await bodyOf(c)
          if (typeof body !== 'string') throw badRequest('invalid_body', 'A note body is text.')
          await store.write(location, c.req.param('slug')!, body)
          return c.body(null, 204)
        })
        app.post(`${base}/:slug/title`, async (c) => {
          const location = locate(c)
          const { title } = await bodyOf(c)
          if (typeof title !== 'string' || !title.trim()) throw badRequest('invalid_title', 'Give the note a title.')
          await store.setTitle(location, c.req.param('slug')!, title.trim())
          return c.body(null, 204)
        })
        app.delete(`${base}/:slug`, async (c) => {
          await store.remove(locate(c), c.req.param('slug')!)
          return c.body(null, 204)
        })
      }

      routes('/v1/worktrees/:id/notes', (c) => ({ scope: 'worktree', worktreeId: ctx.worktrees.get(c.req.param('id')!).id }))
      routes('/v1/projects/:id/notes', (c) => ({ scope: 'project', projectId: ctx.projects.get(c.req.param('id')!).id }))
      routes('/v1/notes', () => ({ scope: 'global' }))

      ctx.onDelete((worktree) => store.clear({ scope: 'worktree', worktreeId: worktree.id }))
      ctx.onRemoveProject((project) => store.clear({ scope: 'project', projectId: project.id }))
    },
  }
}
