import type { Worktree } from '@gouda/protocol/domain.ts'
import { pushWorktree } from '@gouda/server/push.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import { failing } from './failures.ts'
import { GitChanges, type GitTimeouts } from './git-changes.ts'
import { operable, refuseBusy, type WorktreeBusy } from './guards.ts'

export type ChangesPluginOptions = {
  /** What can be working in a worktree, such as a Claude turn or a workflow run, which pull, rebase and discard ask before changing. */
  busy?: WorktreeBusy[]
  /** Replaces how long git may run, for tests. */
  timeouts?: Partial<GitTimeouts>
}

export function changesPlugin(options: ChangesPluginOptions = {}): ServerPlugin {
  const busy = options.busy ?? []
  return {
    id: 'changes',
    init(ctx) {
      const git = new GitChanges(ctx.env, options.timeouts)
      const { app } = ctx
      const rootOf = (id: string) => ctx.worktrees.get(id).path
      const refresh = (id: string) => void ctx.gitStatus.refresh(ctx.worktrees.get(id))
      const pathsOf = async (req: { json(): Promise<unknown> }) => ((await req.json()) as { paths?: unknown }).paths as string[]
      const flags = async (req: { json(): Promise<unknown> }) => ((await req.json().catch(() => null)) ?? {}) as { force?: unknown; rebase?: unknown }
      const forced = async (req: { json(): Promise<unknown> }) => (await flags(req)).force === true
      // Published even when the counts read the same, so the editor reloads files the operation rewrote.
      const changed = async (worktree: Worktree) => (await ctx.gitStatus.refresh(worktree, { force: true })) ?? (await ctx.gitStatus.status(worktree.id))

      app.get('/v1/worktrees/:id/changes', async (c) => c.json({ files: await failing(git.list(rootOf(c.req.param('id')))) }))
      app.get('/v1/worktrees/:id/changes/diff', async (c) => {
        const staged = c.req.query('staged') === '1'
        return c.json({ diff: await failing(git.diff(rootOf(c.req.param('id')), c.req.query('path') ?? '', staged)) })
      })
      app.post('/v1/worktrees/:id/changes/stage', async (c) => {
        const id = c.req.param('id')
        await failing(git.stage(rootOf(id), await pathsOf(c.req)))
        refresh(id)
        return c.body(null, 204)
      })
      app.post('/v1/worktrees/:id/changes/unstage', async (c) => {
        const id = c.req.param('id')
        await failing(git.unstage(rootOf(id), await pathsOf(c.req)))
        refresh(id)
        return c.body(null, 204)
      })
      app.post('/v1/worktrees/:id/changes/commit', async (c) => {
        const id = c.req.param('id')
        const body = (await c.req.json()) as { message?: unknown; all?: unknown; amend?: unknown }
        const sha = await failing(git.commit(rootOf(id), String(body.message ?? ''), body.all === true, body.amend === true))
        refresh(id)
        return c.json({ sha })
      })
      app.post('/v1/worktrees/:id/changes/push', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        await pushWorktree(ctx, worktree, { force: await forced(c.req) })
        return c.json({ status: await ctx.gitStatus.status(worktree.id) })
      })
      app.post('/v1/worktrees/:id/changes/fetch', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        await failing(git.fetch(worktree.path))
        return c.json({ status: await changed(worktree) })
      })
      app.post('/v1/worktrees/:id/changes/pull', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        const body = await flags(c.req)
        refuseBusy(worktree, busy, body.force === true)
        await failing(git.pull(worktree.path, body.rebase === true))
        return c.json({ status: await changed(worktree) })
      })
      app.post('/v1/worktrees/:id/changes/rebase', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        refuseBusy(worktree, busy, await forced(c.req))
        await failing(git.rebaseOn(worktree.path, ctx.projects.get(worktree.projectId).defaultBranch))
        return c.json({ status: await changed(worktree) })
      })
      app.post('/v1/worktrees/:id/changes/continue', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        await failing(git.continue(worktree.path))
        return c.json({ status: await changed(worktree) })
      })
      app.post('/v1/worktrees/:id/changes/abort', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        await failing(git.abort(worktree.path))
        return c.json({ status: await changed(worktree) })
      })
      app.post('/v1/worktrees/:id/changes/discard', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        const body = (await c.req.json()) as { paths?: unknown; from?: unknown; force?: unknown }
        refuseBusy(worktree, busy, body.force === true)
        await failing(git.discard(worktree.path, body.paths as string[], body.from == null ? undefined : String(body.from)))
        return c.json({ status: await changed(worktree) })
      })
      app.post('/v1/worktrees/:id/changes/discard-all', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        refuseBusy(worktree, busy, await forced(c.req))
        await failing(git.discardAll(worktree.path))
        return c.json({ status: await changed(worktree) })
      })
      app.get('/v1/worktrees/:id/changes/head', async (c) => c.json(await failing(git.head(operable(ctx, c.req.param('id')).path))))
    },
  }
}
