import { GitError, PushError } from '@gouda/server/git.ts'
import { conflict } from '@gouda/server/http.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import { GitChanges } from './git-changes.ts'

export function changesPlugin(): ServerPlugin {
  return {
    id: 'changes',
    init(ctx) {
      const git = new GitChanges(ctx.env)
      const { app } = ctx
      const rootOf = (id: string) => ctx.worktrees.get(id).path
      const refresh = (id: string) => void ctx.gitStatus.refresh(ctx.worktrees.get(id))
      const pathsOf = async (req: { json(): Promise<unknown> }) => ((await req.json()) as { paths?: unknown }).paths as string[]

      app.get('/v1/worktrees/:id/changes', async (c) => c.json({ files: await git.list(rootOf(c.req.param('id'))) }))
      app.get('/v1/worktrees/:id/changes/diff', async (c) => {
        const staged = c.req.query('staged') === '1'
        return c.json({ diff: await git.diff(rootOf(c.req.param('id')), c.req.query('path') ?? '', staged) })
      })
      app.post('/v1/worktrees/:id/changes/stage', async (c) => {
        const id = c.req.param('id')
        await git.stage(rootOf(id), await pathsOf(c.req))
        refresh(id)
        return c.body(null, 204)
      })
      app.post('/v1/worktrees/:id/changes/unstage', async (c) => {
        const id = c.req.param('id')
        await git.unstage(rootOf(id), await pathsOf(c.req))
        refresh(id)
        return c.body(null, 204)
      })
      app.post('/v1/worktrees/:id/changes/commit', async (c) => {
        const id = c.req.param('id')
        const body = (await c.req.json()) as { message?: unknown; all?: unknown }
        const sha = await git.commit(rootOf(id), String(body.message ?? ''), body.all === true)
        refresh(id)
        return c.json({ sha })
      })
      app.post('/v1/worktrees/:id/changes/push', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        try {
          await ctx.git.push(worktree.path)
        } catch (error) {
          if (error instanceof PushError) throw conflict(`push_${error.reason}`, error.message)
          if (error instanceof GitError) throw conflict('push_failed', error.stderr.trim() || error.message)
          throw error
        }
        return c.json({ status: await ctx.gitStatus.status(worktree.id) })
      })
    },
  }
}
