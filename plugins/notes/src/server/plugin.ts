import { join } from 'node:path'
import type { Context } from 'hono'
import { isProjectFolder, type Worktree } from '@gouda/protocol/domain.ts'
import type { ContextSection } from '@gouda/plugin-agents/server/context.ts'
import type { AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import { badRequest } from '@gouda/server/http.ts'
import type { ServerPlugin, ServiceContext } from '@gouda/server/service.ts'
import type { NotesChanged } from '../contract/notes.ts'
import { globalContextSection, notesSection, projectNotesSection } from './context.ts'
import { migrateScopedNotes } from './migrate.ts'
import { NotesStore, type NoteWriter } from './store.ts'
import { notesTools } from './tools.ts'

const bodyOf = async (c: Context): Promise<Record<string, unknown>> => {
  const body = await c.req.json().catch(() => null)
  return body && typeof body === 'object' ? body : {}
}

export type NotesPlugin = ServerPlugin & {
  /** What Claude is told from notes: the worktree's own, its project's Main's, and the global context setting. */
  contextSections: ContextSection[]
  /** Claude's tools for reading and writing the session's worktree's notes. */
  agentTools: AgentTool[]
  /** Adds a paragraph to the end of a note, starting it as `writer`'s if it doesn't exist yet. */
  append(worktreeId: string, slug: string, text: string, writer: NoteWriter): Promise<void>
  setIncluded(worktreeId: string, slug: string, included: boolean): Promise<void>
  remove(worktreeId: string, slug: string): Promise<void>
}

/** How long a handoff note a finished run set aside is kept, for a retry to give back. */
const HANDOFFS_KEPT_MS = 3 * 24 * 60 * 60_000
const SWEEP_FIRST_MS = 60_000
const SWEEP_EVERY_MS = 6 * 60 * 60_000

export function notesPlugin(options: { handoffsKeptMs?: number; sweepEveryMs?: number } = {}): NotesPlugin {
  let store: NotesStore | null = null
  let started: ServiceContext | null = null
  const ready = (): NotesStore => {
    if (!store) throw new Error('The notes plugin has not started.')
    return store
  }
  const mainOf = (projectId: string): Worktree | null => started?.worktrees.list(projectId).find(isProjectFolder) ?? null
  const append = (worktreeId: string, slug: string, text: string, writer: NoteWriter) => ready().append(worktreeId, slug, text, writer)
  return {
    id: 'notes',
    contextSections: [
      notesSection(() => store),
      projectNotesSection(() => store, (worktree) => mainOf(worktree.projectId)),
      globalContextSection(() => started?.settings.get().globalContext ?? null),
    ],
    agentTools: notesTools({
      list: (worktreeId) => ready().list(worktreeId),
      read: (worktreeId, slug) => ready().read(worktreeId, slug),
      write: (worktreeId, slug, body, writer) => ready().write(worktreeId, slug, body, writer),
      append,
    }),
    append,
    setIncluded: (worktreeId, slug, included) => ready().setIncluded(worktreeId, slug, included),
    remove: (worktreeId, slug) => ready().remove(worktreeId, slug),
    async init(ctx) {
      const root = join(ctx.dataDir, 'notes')
      const notes = new NotesStore(root, (worktreeId) => ctx.events.publish('notes:changed', { worktreeId } satisfies NotesChanged))
      started = ctx
      await migrateScopedNotes(root, {
        mainNotesDir: (projectId) => {
          const main = mainOf(projectId)
          return main ? notes.dir(main.id) : null
        },
        globalContext: () => ctx.settings.get().globalContext,
        setGlobalContext: (globalContext) => ctx.settings.patch({ globalContext }),
      })
      store = notes
      const { app } = ctx

      const base = '/v1/worktrees/:id/notes'
      const worktreeOf = (c: Context) => ctx.worktrees.get(c.req.param('id')!).id
      app.get(base, async (c) => c.json(await notes.list(worktreeOf(c))))
      app.post(base, async (c) => {
        const worktreeId = worktreeOf(c)
        const { title, scratchpad } = await bodyOf(c)
        if (typeof title !== 'string') throw badRequest('invalid_title', 'Give the note a title.')
        return c.json(await notes.create(worktreeId, title, { scratchpad: scratchpad === true }), 201)
      })
      app.get(`${base}/:slug`, async (c) => c.json(await notes.read(worktreeOf(c), c.req.param('slug')!)))
      app.patch(`${base}/:slug`, async (c) => {
        const worktreeId = worktreeOf(c)
        const { body } = await bodyOf(c)
        if (typeof body !== 'string') throw badRequest('invalid_body', 'A note body is text.')
        await notes.write(worktreeId, c.req.param('slug')!, body)
        return c.body(null, 204)
      })
      app.post(`${base}/:slug/title`, async (c) => {
        const worktreeId = worktreeOf(c)
        const { title } = await bodyOf(c)
        if (typeof title !== 'string' || !title.trim()) throw badRequest('invalid_title', 'Give the note a title.')
        await notes.setTitle(worktreeId, c.req.param('slug')!, title.trim())
        return c.body(null, 204)
      })
      app.post(`${base}/:slug/included`, async (c) => {
        const worktreeId = worktreeOf(c)
        const { included } = await bodyOf(c)
        if (typeof included !== 'boolean') throw badRequest('invalid_included', 'Say whether the note is included.')
        await notes.setIncluded(worktreeId, c.req.param('slug')!, included)
        return c.body(null, 204)
      })
      app.delete(`${base}/:slug`, async (c) => {
        await notes.remove(worktreeOf(c), c.req.param('slug')!)
        return c.body(null, 204)
      })

      ctx.onDelete((worktree) => notes.clear(worktree.id))

      let sweeping: Promise<void> = Promise.resolve()
      const sweep = () => {
        sweeping = notes.removeSetAside('handoff', Date.now() - (options.handoffsKeptMs ?? HANDOFFS_KEPT_MS)).catch(() => {})
      }
      const firstSweep = setTimeout(sweep, Math.min(SWEEP_FIRST_MS, options.sweepEveryMs ?? SWEEP_FIRST_MS)).unref()
      const sweeps = setInterval(sweep, options.sweepEveryMs ?? SWEEP_EVERY_MS).unref()
      ctx.onClose(async () => {
        clearTimeout(firstSweep)
        clearInterval(sweeps)
        await sweeping
      })
    },
  }
}
