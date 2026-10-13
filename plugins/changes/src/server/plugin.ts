import { followsCheckout, WORKTREE_OWNED, type Worktree } from '@gouda/protocol/domain.ts'
import { isSafeBranchName } from '@gouda/core/command/ref-safety.ts'
import { claudeGenerator, type ClaudeGenerator, type ClaudeReply } from '@gouda/server/claude.ts'
import { badRequest, conflict, HttpError } from '@gouda/server/http.ts'
import { pushWorktree } from '@gouda/server/push.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import type { BranchChanges, CommitLog, CommitMessage, LinesRequest, RestartRequest, StashApplied, Switched, TakeRequest } from '../contract/changes.ts'
import { branchesOf, branchInUse, switchRequest } from './branches.ts'
import { cleanCommitMessage, COMMIT_MESSAGE_SYSTEM, commitFiles, commitPrompt, commitScope, readable, splitByBudget } from './commit-message.ts'
import { failing } from './failures.ts'
import { GitChanges, GitFailure, REFUSALS, type GitTimeouts } from './git-changes.ts'
import { GitLocks, operable, refuseBusy, type WorktreeBusy } from './guards.ts'
import { Stashes } from './stashes.ts'

const LOG_PAGE = 50
const MAX_LOG_PAGE = 200

/** A whole number from a query string, kept within `min` and `max`, or `fallback` when it isn't one. */
function queryInt(text: string | undefined, min: number, max: number, fallback: number): number {
  const value = Number(text)
  return text && Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback
}

/** The branch a rebase or merge takes in: the one asked for, such as a pull request's base, else the default branch. */
function baseOf(base: unknown, defaultBranch: string): string {
  if (base == null) return defaultBranch
  if (typeof base !== 'string' || !isSafeBranchName(base) || base.startsWith('-')) throw badRequest('bad_branch', 'That isn’t a branch git can use.')
  return base
}

export type ChangesPluginOptions = {
  /** What can be working in a worktree, such as a Claude turn or a workflow run, which pull, rebase and discard ask before changing. */
  busy?: WorktreeBusy[]
  /** Replaces how long git may run, for tests. */
  timeouts?: Partial<GitTimeouts>
  /** Asks Claude to write a commit message. */
  claude?: ClaudeGenerator
}

export function changesPlugin(options: ChangesPluginOptions = {}): ServerPlugin {
  const busy = options.busy ?? []
  return {
    id: 'changes',
    init(ctx) {
      const git = new GitChanges(ctx.env, options.timeouts)
      const locks = new GitLocks()
      const stashes = new Stashes(git, ctx.events)
      const claude = options.claude ?? claudeGenerator(ctx.env, () => ctx.settings.get().claudePath)
      const { app } = ctx
      const rootOf = (id: string) => ctx.worktrees.get(id).path
      const refresh = (id: string) => void ctx.gitStatus.refresh(ctx.worktrees.get(id))
      const pathsOf = async (req: { json(): Promise<unknown> }) => ((await req.json()) as { paths?: unknown }).paths as string[]
      const flags = async (req: { json(): Promise<unknown> }) => ((await req.json().catch(() => null)) ?? {}) as { force?: unknown; rebase?: unknown; base?: unknown; remote?: unknown; all?: unknown }
      const forced = async (req: { json(): Promise<unknown> }) => (await flags(req)).force === true
      // Published even when the counts read the same, so the editor reloads files the operation rewrote.
      const changed = async (worktree: Worktree) => (await ctx.gitStatus.refresh(worktree, { force: true })) ?? (await ctx.gitStatus.status(worktree.id))

      app.get('/v1/worktrees/:id/changes', async (c) => c.json({ files: await failing(git.list(rootOf(c.req.param('id')))) }))
      app.get('/v1/worktrees/:id/changes/diff', async (c) => {
        const staged = c.req.query('staged') === '1'
        return c.json(await failing(git.diff(rootOf(c.req.param('id')), c.req.query('path') ?? '', staged, c.req.query('from'))))
      })
      app.get('/v1/worktrees/:id/changes/log', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        const { defaultBranch: base, baseRemote } = ctx.projects.get(worktree.projectId)
        const baseRef = await ctx.git.baseRef(worktree.path, base, baseRemote)
        const skip = queryInt(c.req.query('skip'), 0, Number.MAX_SAFE_INTEGER, 0)
        const limit = queryInt(c.req.query('limit'), 1, MAX_LOG_PAGE, LOG_PAGE)
        const remote = await ctx.git.pushRemote(worktree.path)
        const pushRemote = (await ctx.git.remote(worktree.path, remote)) ? remote : null
        const page = await failing(git.log(worktree.path, { head: c.req.query('head') || undefined, skip, limit, baseRef, pushRemote }))
        return c.json({ ...page, base, pushRemote } satisfies CommitLog)
      })
      app.get('/v1/worktrees/:id/changes/commits/:sha', async (c) => c.json(await failing(git.commitDetail(rootOf(c.req.param('id')), c.req.param('sha')))))
      app.get('/v1/worktrees/:id/changes/commits/:sha/diff', async (c) => {
        const diff = await failing(git.commitDiff(rootOf(c.req.param('id')), c.req.param('sha'), c.req.query('path') ?? '', c.req.query('from')))
        return c.json({ diff })
      })
      const branchBase = async (worktree: Worktree) => {
        const { defaultBranch, baseRemote } = ctx.projects.get(worktree.projectId)
        return ctx.git.baseRef(worktree.path, defaultBranch, baseRemote)
      }
      app.get('/v1/worktrees/:id/changes/branch', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        const baseRef = await branchBase(worktree)
        const found = baseRef ? await failing(git.branchChanges(worktree.path, baseRef)) : null
        const base = baseRef?.replace(/^refs\/(remotes|heads)\//, '') ?? null
        return c.json({ base, mergeBase: found?.mergeBase ?? null, files: found?.files ?? [] } satisfies BranchChanges)
      })
      app.get('/v1/worktrees/:id/changes/branch/diff', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        const baseRef = await branchBase(worktree)
        const diff = baseRef ? await failing(git.branchDiff(worktree.path, baseRef, c.req.query('path') ?? '', c.req.query('from'))) : ''
        return c.json({ diff })
      })
      app.post('/v1/worktrees/:id/changes/stage', async (c) => {
        const { id, path } = operable(ctx, c.req.param('id'))
        const paths = await pathsOf(c.req)
        const force = await forced(c.req)
        await locks.hold(id, () => failing(git.stage(path, paths, force)))
        refresh(id)
        return c.body(null, 204)
      })
      app.post('/v1/worktrees/:id/changes/unstage', async (c) => {
        const { id, path } = operable(ctx, c.req.param('id'))
        const paths = await pathsOf(c.req)
        await locks.hold(id, () => failing(git.unstage(path, paths)))
        refresh(id)
        return c.body(null, 204)
      })
      app.post('/v1/worktrees/:id/changes/lines', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        const request = linesRequest(await c.req.json())
        return locks.hold(worktree.id, async () => {
          if (request.action !== 'discard') {
            await failing(git.lines(worktree.path, request))
            refresh(worktree.id)
            return c.body(null, 204)
          }
          refuseBusy(worktree, busy, request.force === true)
          await failing(git.lines(worktree.path, request))
          return c.json({ status: await changed(worktree) })
        })
      })
      app.post('/v1/worktrees/:id/changes/commit', async (c) => {
        const { id, path } = operable(ctx, c.req.param('id'))
        const body = (await c.req.json()) as { message?: unknown; all?: unknown; amend?: unknown }
        const sha = await locks.hold(id, () => failing(git.commit(path, String(body.message ?? ''), body.all === true, body.amend === true)))
        refresh(id)
        return c.json({ sha })
      })
      // Push to… names the remote, which then stays the branch's push remote.
      app.post('/v1/worktrees/:id/changes/push', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        const body = await flags(c.req)
        const remote = body.remote == null ? undefined : String(body.remote)
        if (remote != null && !(await ctx.git.remote(worktree.path, remote))) throw badRequest('bad_remote', `There's no remote called ${remote}.`)
        await pushWorktree(ctx, worktree, { force: body.force === true, remote })
        return c.json({ status: await ctx.gitStatus.status(worktree.id) })
      })
      // The push remote and the base remote, or with `all`, every remote.
      app.post('/v1/worktrees/:id/changes/fetch', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        if ((await flags(c.req)).all === true) await failing(git.fetchAll(worktree.path))
        else await failing(git.fetch(worktree.path, [await ctx.git.pushRemote(worktree.path), ctx.projects.get(worktree.projectId).baseRemote]))
        return c.json({ status: await ctx.gitStatus.status(worktree.id) })
      })
      app.post('/v1/worktrees/:id/changes/pull', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        const body = await flags(c.req)
        return locks.hold(worktree.id, async () => {
          refuseBusy(worktree, busy, body.force === true)
          await failing(git.pull(worktree.path, { remote: await ctx.git.pushRemote(worktree.path), rebase: body.rebase === true }))
          return c.json({ status: await changed(worktree) })
        })
      })
      for (const route of ['rebase', 'merge'] as const) {
        app.post(`/v1/worktrees/:id/changes/${route}`, async (c) => {
          const worktree = operable(ctx, c.req.param('id'))
          const body = await flags(c.req)
          const project = ctx.projects.get(worktree.projectId)
          const base = baseOf(body.base, project.defaultBranch)
          return locks.hold(worktree.id, async () => {
            refuseBusy(worktree, busy, body.force === true)
            await failing(route === 'rebase' ? git.rebaseOn(worktree.path, base, project.baseRemote) : git.mergeIn(worktree.path, base, project.baseRemote))
            return c.json({ status: await changed(worktree) })
          })
        })
      }
      app.post('/v1/worktrees/:id/changes/continue', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        return locks.hold(worktree.id, async () => {
          await failing(git.continue(worktree.path))
          return c.json({ status: await changed(worktree) })
        })
      })
      app.post('/v1/worktrees/:id/changes/skip', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        return locks.hold(worktree.id, async () => {
          await failing(git.skip(worktree.path))
          return c.json({ status: await changed(worktree) })
        })
      })
      app.post('/v1/worktrees/:id/changes/abort', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        return locks.hold(worktree.id, async () => {
          await failing(git.abort(worktree.path))
          return c.json({ status: await changed(worktree) })
        })
      })
      app.get('/v1/worktrees/:id/changes/conflicts', async (c) => c.json(await failing(git.conflicts(rootOf(c.req.param('id'))))))
      app.post('/v1/worktrees/:id/changes/conflicts/take', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        const request = takeRequest(await c.req.json().catch(() => null))
        return locks.hold(worktree.id, async () => {
          refuseBusy(worktree, busy, request.force === true)
          await failing(git.take(worktree.path, request.path, request.side))
          return c.json({ status: await changed(worktree) })
        })
      })
      app.post('/v1/worktrees/:id/changes/conflicts/restart', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        const request = restartRequest(await c.req.json().catch(() => null))
        return locks.hold(worktree.id, async () => {
          refuseBusy(worktree, busy, request.force === true)
          await failing(git.restart(worktree.path, request.path))
          return c.json({ status: await changed(worktree) })
        })
      })
      app.post('/v1/worktrees/:id/changes/discard', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        const body = (await c.req.json()) as { paths?: unknown; from?: unknown; force?: unknown }
        return locks.hold(worktree.id, async () => {
          refuseBusy(worktree, busy, body.force === true)
          await failing(git.discard(worktree.path, body.paths as string[], body.from == null ? undefined : String(body.from)))
          return c.json({ status: await changed(worktree) })
        })
      })
      app.post('/v1/worktrees/:id/changes/discard-all', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        const force = await forced(c.req)
        return locks.hold(worktree.id, async () => {
          refuseBusy(worktree, busy, force)
          await failing(git.discardAll(worktree.path))
          return c.json({ status: await changed(worktree) })
        })
      })
      app.get('/v1/worktrees/:id/changes/stashes', async (c) => c.json(await failing(git.stashes(rootOf(c.req.param('id'))))))
      app.post('/v1/worktrees/:id/changes/stash', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        const body = ((await c.req.json().catch(() => null)) ?? {}) as { message?: unknown; force?: unknown }
        const message = typeof body.message === 'string' ? body.message.trim() : ''
        return locks.hold(worktree.id, async () => {
          refuseBusy(worktree, busy, body.force === true)
          const sha = await stashes.push(worktree, message || undefined)
          return c.json({ sha, status: await changed(worktree) })
        })
      })
      for (const action of ['apply', 'pop'] as const) {
        app.post(`/v1/worktrees/:id/changes/stashes/:sha/${action}`, async (c) => {
          const worktree = operable(ctx, c.req.param('id'))
          const force = await forced(c.req)
          return locks.hold(worktree.id, async () => {
            refuseBusy(worktree, busy, force)
            const { conflicted } = await stashes.apply(worktree, c.req.param('sha'), action === 'pop')
            return c.json({ status: await changed(worktree), conflicted } satisfies StashApplied)
          })
        })
      }
      // Dropping leaves every worktree's files alone, so nothing working in this one is asked.
      app.post('/v1/worktrees/:id/changes/stashes/:sha/drop', async (c) => {
        await stashes.drop(operable(ctx, c.req.param('id')), c.req.param('sha'))
        return c.body(null, 204)
      })
      app.get('/v1/worktrees/:id/changes/stashes/:sha', async (c) => c.json(await failing(git.stashDetail(rootOf(c.req.param('id')), c.req.param('sha')))))
      app.get('/v1/worktrees/:id/changes/stashes/:sha/diff', async (c) => {
        const diff = await failing(git.stashDiff(rootOf(c.req.param('id')), c.req.param('sha'), c.req.query('path') ?? '', c.req.query('from')))
        return c.json({ diff })
      })
      app.get('/v1/worktrees/:id/changes/branches', async (c) => c.json(await branchesOf(ctx, ctx.worktrees.get(c.req.param('id')))))
      // The switch left the tree as the stash found it, so the stash pops back cleanly. If it can't, it stays, named in the refusal.
      const unstash = async (worktree: Worktree, stashed: string, refused: unknown) => {
        const popped = await stashes.apply(worktree, stashed, true).then(({ conflicted }) => !conflicted, () => false)
        if (popped || !(refused instanceof HttpError)) return
        throw new HttpError(refused.status, refused.code, `${refused.message} Your changes are kept in a stash.`, { ...refused.details, stashed })
      }
      app.post('/v1/worktrees/:id/changes/switch', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        if (!followsCheckout(worktree)) throw conflict('worktree_owned', WORKTREE_OWNED)
        const request = switchRequest(await c.req.json().catch(() => null))
        return locks.hold(worktree.id, async () => {
          refuseBusy(worktree, busy, request.force === true)
          const args = await failing(git.switchArgs(worktree.path, request))
          const stashed = request.stash ? await stashes.push(worktree, `before switching to ${request.branch}`).catch(nothingToStash) : null
          await failing(git.switch(worktree.path, args).catch((error: unknown) => {
            if (error instanceof GitFailure && error.code === 'branch_in_use' && error.detail.path) throw branchInUse(ctx, worktree, request.branch, error.detail.path)
            throw error
          })).catch(async (error: unknown) => {
            if (stashed) await unstash(worktree, stashed, error)
            throw error
          })
          ctx.worktrees.followBranch(worktree.id, request.branch)
          return c.json({ status: await changed(worktree), stashed } satisfies Switched)
        })
      })
      // Claude writes a message for what the next commit takes, read fresh rather than from the client's copy. Nothing is committed.
      app.post('/v1/worktrees/:id/changes/message', async (c) => {
        const worktree = operable(ctx, c.req.param('id'))
        const files = await failing(git.list(worktree.path))
        const scope = commitScope(files)
        if (!scope) throw new HttpError(422, 'nothing_to_commit', 'There’s nothing to commit, so nothing to describe.')
        const taken = commitFiles(files, scope)
        const { include, omit } = splitByBudget(taken.filter(readable))
        const named = taken.filter((file) => !readable(file))
        const [branch, patches] = await failing(Promise.all([git.branch(worktree.path), git.patches(worktree.path, include, scope === 'staged')]))
        let reply: ClaudeReply
        try {
          const prompt = commitPrompt({ branch, scope, include, omit, named, patches })
          reply = await claude({ system: COMMIT_MESSAGE_SYSTEM, prompt, cwd: worktree.path, signal: c.req.raw.signal })
        } catch (error) {
          throw new HttpError(502, 'claude_failed', messageOf(error, "Claude couldn't answer."))
        }
        const message = cleanCommitMessage(reply.text)
        if (!message) throw new HttpError(502, 'claude_failed', "Claude's answer was empty.")
        return c.json({ message, usage: reply.usage } satisfies CommitMessage)
      })
      app.get('/v1/worktrees/:id/changes/head', async (c) => c.json(await failing(git.head(operable(ctx, c.req.param('id')).path))))
    },
  }
}

/** A stash that found nothing to save, as no stash at all. */
function nothingToStash(error: unknown): null {
  if (error instanceof HttpError && error.code === 'nothing_to_stash') return null
  throw error
}

/** The body of a take request, refusing a side that isn't ours or theirs. */
function takeRequest(body: unknown): TakeRequest {
  const { path, side, force } = (body ?? {}) as Record<string, unknown>
  if (side !== 'ours' && side !== 'theirs') throw badRequest('bad_side', 'Keep ours or theirs.')
  return { path: String(path ?? ''), side, force: force === true }
}

function restartRequest(body: unknown): RestartRequest {
  const { path, force } = (body ?? {}) as Record<string, unknown>
  return { path: String(path ?? ''), force: force === true }
}

/** The body of a lines request, refusing an action on the wrong side or rows that aren't a list of numbers. */
function linesRequest(body: unknown): LinesRequest {
  const { path, from, side, action, digest, lines, force } = (body ?? {}) as Record<string, unknown>
  const valid = (side === 'staged' && action === 'unstage') || (side === 'unstaged' && (action === 'stage' || action === 'discard'))
  if (!valid) throw badRequest('bad_action', 'Stage or discard from the working tree, and unstage from what’s staged.')
  if (!Array.isArray(lines) || !lines.every((line) => typeof line === 'number')) throw badRequest('bad_lines', REFUSALS.bad_lines)
  return { path: String(path ?? ''), from: from == null ? undefined : String(from), side, action, digest: String(digest ?? ''), lines, force: force === true }
}
