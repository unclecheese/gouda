import { exec } from '@gouda/server/exec.ts'
import { NO_EXT_TRANSPORT } from '@gouda/server/git.ts'
import { badRequest } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import { MERGE_METHODS, REVIEW_EVENTS, SIDES, type Label, type Mentionable, type MergeMethod, type PullConflicts, type PullText, type ReviewEvent, type RunJob, type Side, type Team } from '../contract.ts'
import { failure, ghError } from './errors.ts'
import type { NewPendingComment, PendingComments } from './pending.ts'
import type { PullService } from './pulls.ts'
import { pullBranch } from './branch.ts'
import type { MergeSettingsCache } from './merge-settings.ts'
import type { PullWrites } from './writes.ts'

type RouteContext = { req: { param(name: string): string | undefined; json(): Promise<unknown>; query(name: string): string | undefined } }

/** How many people a mention search answers with. */
const MENTIONS_SHOWN = 10
/** A GitHub login's longest, past which a mention search's terms are cut. */
const MENTION_QUERY_MAX = 39

/** The pull a route names, as the mirror keys it: lower-case `owner/name` and a number. */
export function pullOf(c: RouteContext): { repo: string; number: number } {
  const number = Number(c.req.param('number'))
  if (!Number.isInteger(number) || number <= 0) throw badRequest('bad_number', 'That is not a pull request number.')
  return { repo: `${c.req.param('owner')}/${c.req.param('repo')}`.toLowerCase(), number }
}

export const bodyOf = async (c: RouteContext) => ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>

const mergeMethod = (body: Record<string, unknown>) => {
  const method = body.method ?? 'merge'
  if (!MERGE_METHODS.includes(method as MergeMethod)) throw badRequest('bad_request', 'Unknown merge method.')
  return method as MergeMethod
}

/** What a PATCH writes, each field with the value its writer started from. */
function pullEdit(body: Record<string, unknown>): { edit: Partial<PullText>; base: Partial<PullText> } {
  const from = (body.base && typeof body.base === 'object' ? body.base : {}) as Record<string, unknown>
  const edit: Partial<PullText> = {}
  const base: Partial<PullText> = {}
  const unstarted = () => badRequest('bad_request', 'Each field written needs the value it was edited from.')
  if (body.title !== undefined) {
    if (typeof body.title !== 'string' || !body.title.trim()) throw badRequest('empty_title', 'A title is required.')
    if (typeof from.title !== 'string') throw unstarted()
    edit.title = body.title.trim()
    base.title = from.title
  }
  if (body.body !== undefined) {
    if (typeof body.body !== 'string') throw badRequest('bad_request', 'A body is text.')
    if (typeof from.body !== 'string' && from.body !== null) throw unstarted()
    edit.body = body.body
    base.body = from.body
  }
  if (edit.title === undefined && edit.body === undefined) throw badRequest('bad_request', 'Give a title, a body or both.')
  return { edit, base }
}

const isSide = (side: unknown): side is Side => SIDES.includes(side as Side)
const isLine = (line: unknown): line is number => Number.isInteger(line) && (line as number) > 0

/** A pending comment's place in the diff: a path, a line and a side, and for a span, a start line before it with its side. */
function pendingPlace(body: Record<string, unknown>): Omit<NewPendingComment, 'body'> {
  const { path, line, side = 'RIGHT', startLine = null, startSide = null } = body
  const span = startLine == null || (isLine(startLine) && isLine(line) && startLine < line && (startSide == null || isSide(startSide)))
  if (typeof path !== 'string' || !path || !isLine(line) || !isSide(side) || !span) {
    throw badRequest('bad_request', 'A line comment needs a path, a line and a side.')
  }
  return { path, line, side, startLine: startLine as number | null, startSide: startLine == null ? null : (startSide as Side | null) ?? side }
}

/** git-legal ref characters only, and never a leading dash, so a ref can't be read as a flag. */
const isValidRef = (ref: string) => !ref.startsWith('-') && /^[A-Za-z0-9._/-]+$/.test(ref)

/** Conflicting paths from `git merge-tree --name-only`: the lines after the tree id, up to the first blank. */
export function conflictNames(stdout: string): string[] {
  const lines = stdout.split('\n')
  const files: string[] = []
  for (let i = 1; i < lines.length && lines[i] !== ''; i++) files.push(lines[i]!)
  return files
}

export function pullRoutes(ctx: ServiceContext, pulls: PullService, writes: PullWrites, pending: PendingComments): void {
  const { app } = ctx
  const base = '/v1/github/repos/:owner/:repo/pulls/:number'

  app.get(base, async (c) => {
    const { repo, number } = pullOf(c)
    return c.json(await pulls.detail(repo, number, { force: c.req.query('force') === '1' }))
  })

  app.patch(base, async (c) => {
    const { edit, base: from } = pullEdit(await bodyOf(c))
    return c.json(await writes.edit(pullOf(c), edit, from))
  })

  app.post(`${base}/merge`, async (c) => {
    const method = mergeMethod(await bodyOf(c))
    return c.json(await writes.merge(pullOf(c), method))
  })

  app.post(`${base}/update-branch`, async (c) => {
    await writes.updateBranch(pullOf(c))
    return c.json({ ok: true })
  })

  app.get(`${base}/branch`, async (c) => c.json(await pullBranch(pulls, pullOf(c))))
  app.delete(`${base}/branch`, async (c) => {
    await writes.deleteBranch(pullOf(c))
    return c.json({ ok: true })
  })

  app.post(`${base}/auto-merge`, async (c) => {
    const method = mergeMethod(await bodyOf(c))
    return c.json(await writes.enableAutoMerge(pullOf(c), method))
  })

  app.delete(`${base}/auto-merge`, async (c) => c.json(await writes.disableAutoMerge(pullOf(c))))

  app.post(`${base}/draft`, async (c) => {
    const draft = (await bodyOf(c)).draft === true
    return c.json(await writes.setDraft(pullOf(c), draft))
  })

  app.post(`${base}/close`, async (c) => c.json(await writes.setState(pullOf(c), 'closed')))
  app.post(`${base}/reopen`, async (c) => c.json(await writes.setState(pullOf(c), 'open')))

  const text = async (c: RouteContext, field: string) => {
    const value = (await bodyOf(c))[field]
    if (typeof value !== 'string' || !value.trim()) throw badRequest(`empty_${field}`, `A ${field} is required.`)
    return value.trim()
  }
  const comment = async (c: RouteContext) => text(c, 'body').catch(() => {
    throw badRequest('empty_body', 'Write something first.')
  })
  app.post(`${base}/labels`, async (c) => {
    const name = await text(c, 'name')
    return c.json(await writes.addLabels(pullOf(c), [name]))
  })
  app.delete(`${base}/labels/:name`, async (c) => c.json(await writes.removeLabel(pullOf(c), c.req.param('name'))))

  app.post(`${base}/requested-reviewers`, async (c) => {
    const login = await text(c, 'login')
    return c.json(await writes.requestReviewers(pullOf(c), { logins: [login] }))
  })
  app.delete(`${base}/requested-reviewers/:login`, async (c) => c.json(await writes.removeReviewers(pullOf(c), { logins: [c.req.param('login')] })))
  app.post(`${base}/requested-teams`, async (c) => {
    const slug = await text(c, 'slug')
    return c.json(await writes.requestReviewers(pullOf(c), { teams: [slug] }))
  })
  app.delete(`${base}/requested-teams/:slug`, async (c) => c.json(await writes.removeReviewers(pullOf(c), { teams: [c.req.param('slug')] })))

  app.post(`${base}/comments`, async (c) => {
    const body = await comment(c)
    return c.json(await writes.comment(pullOf(c), body))
  })

  app.get(`${base}/pending-comments`, (c) => c.json(pending.list(pullOf(c))))
  app.post(`${base}/pending-comments`, async (c) => {
    const body = await comment(c)
    const place = pendingPlace(await bodyOf(c))
    return c.json(pending.add(pullOf(c), { ...place, body }))
  })
  app.delete(`${base}/pending-comments/:id`, (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) throw badRequest('bad_id', 'That is not a pending comment.')
    pending.remove(pullOf(c), [id])
    return c.json({ ok: true })
  })

  // The review takes every pending comment, which are discarded once GitHub has them.
  app.post(`${base}/reviews`, async (c) => {
    const { event, body } = await bodyOf(c)
    if (!REVIEW_EVENTS.includes(event as ReviewEvent)) throw badRequest('bad_request', 'Unknown review verdict.')
    const trimmed = typeof body === 'string' ? body.trim() : ''
    const pull = pullOf(c)
    const comments = pending.list(pull)
    if (event !== 'APPROVE' && !trimmed && !comments.length) throw badRequest('body_required', 'Say what needs to change.')
    await writes.review(pull, event as ReviewEvent, trimmed, comments)
    pending.remove(pull, comments.map((comment) => comment.id))
    return c.json({ ok: true })
  })

  app.post(`${base}/runs/:runId/rerun`, async (c) => {
    const runId = Number(c.req.param('runId'))
    if (!Number.isInteger(runId) || runId <= 0) throw badRequest('bad_id', 'That is not a run or job id.')
    await writes.rerun(pullOf(c), runId)
    return c.json({ ok: true })
  })

  app.post(`${base}/review-comments`, async (c) => {
    const body = await comment(c)
    const { path, line, side } = pendingPlace({ ...(await bodyOf(c)), startLine: null })
    await writes.lineComment(pullOf(c), { path, line, side, body })
    return c.json({ ok: true })
  })

  app.post(`${base}/review-comments/:commentId/replies`, async (c) => {
    const body = await comment(c)
    const commentId = Number(c.req.param('commentId'))
    if (!Number.isInteger(commentId) || commentId <= 0) throw badRequest('bad_request', 'That is not a review comment.')
    await writes.reply(pullOf(c), commentId, body)
    return c.json({ ok: true })
  })

  app.post(`${base}/threads/:threadId/resolve`, async (c) => {
    const resolved = (await bodyOf(c)).resolved === true
    await writes.resolve(pullOf(c), c.req.param('threadId'), resolved)
    return c.json({ resolved })
  })

  app.get(`${base}/files`, async (c) => {
    const { repo, number } = pullOf(c)
    return c.json(await pulls.files(repo, number, { force: c.req.query('force') === '1' }))
  })

  app.post(`${base}/viewed`, async (c) => {
    const body = await bodyOf(c)
    if (typeof body.path !== 'string' || !body.path) throw badRequest('bad_request', 'A path is required.')
    const { repo, number } = pullOf(c)
    const viewed = body.viewed === true
    if (pulls.mirror.setViewed(repo, number, body.path, viewed, Date.now())) pulls.synced(repo, number)
    return c.json({ path: body.path, viewed })
  })

  app.get(`${base}/conflicts`, async (c) => {
    const { repo, number } = pullOf(c)
    const unavailable: PullConflicts = { available: false, files: [] }
    const project = ctx.projects.list().find((p) => p.githubRepo?.toLowerCase() === repo)
    const baseRef = c.req.query('base') || pulls.mirror.read(repo, number)?.pull?.baseRef || ''
    if (!project || !isValidRef(baseRef)) return c.json(unavailable)
    const checkout = project.repoPath
    const env = { ...ctx.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
    const refs = { base: `refs/gouda/conflict/${number}/base`, head: `refs/gouda/conflict/${number}/head` }
    const fetch = [...NO_EXT_TRANSPORT, 'fetch', '--no-tags', '--quiet', project.baseRemote, `+refs/heads/${baseRef}:${refs.base}`, `+refs/pull/${number}/head:${refs.head}`]
    const fetched = await exec('git', fetch, { cwd: checkout, env })
    if (fetched.code !== 0) return c.json(unavailable)
    const merged = await exec('git', ['merge-tree', '--write-tree', '--name-only', refs.base, refs.head], { cwd: checkout, env, timeoutMs: 30_000 })
    if (merged.code === 0) return c.json({ available: true, files: [] } satisfies PullConflicts)
    if (merged.code === 1) return c.json({ available: true, files: conflictNames(merged.stdout) } satisfies PullConflicts)
    return c.json(unavailable)
  })
}

/** GitHub Actions reads for the checks section. Uncached: job logs go stale fast. */
export function actionsRoutes(ctx: ServiceContext, pulls: PullService): void {
  const { app } = ctx
  const base = '/v1/github/repos/:owner/:repo/actions'
  const repoOf = (c: RouteContext) => `${c.req.param('owner')}/${c.req.param('repo')}`
  const idOf = (c: RouteContext, name: string) => {
    const id = Number(c.req.param(name))
    if (!Number.isInteger(id) || id <= 0) throw badRequest('bad_id', 'That is not a run or job id.')
    return id
  }

  app.get(`${base}/runs/:runId/jobs`, async (c) => {
    const res = await pulls.client.restOk(await pulls.token(), `/repos/${repoOf(c)}/actions/runs/${idOf(c, 'runId')}/jobs?per_page=100`)
    const { jobs = [] } = (await res.json()) as { jobs?: RunJob[] }
    return c.json({
      jobs: jobs.map((j) => ({
        id: j.id,
        name: j.name,
        status: j.status,
        conclusion: j.conclusion,
        steps: (j.steps ?? []).map((s) => ({ number: s.number, name: s.name, status: s.status, conclusion: s.conclusion })),
      })),
    })
  })

  app.get(`${base}/jobs/:jobId/logs`, async (c) => {
    const res = await pulls.client.rest(await pulls.token(), `/repos/${repoOf(c)}/actions/jobs/${idOf(c, 'jobId')}/logs`, { redirect: 'manual' })
    const location = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && location) {
      const blob = await fetch(location, { signal: AbortSignal.timeout(30_000) })
      if (!blob.ok) throw failure(502, 'github_unavailable')
      return c.json({ text: await blob.text() })
    }
    const error = ghError(res)
    if (error) throw error
    return c.json({ text: await res.text() })
  })

}

/** Repo-wide lists the label, reviewer and base branch pickers choose from, and how the repo merges. */
export function repoRoutes(ctx: ServiceContext, pulls: PullService, mergeSettings: MergeSettingsCache): void {
  const { app } = ctx
  const base = '/v1/github/repos/:owner/:repo'
  app.get(`${base}/merge-settings`, async (c) => c.json(await mergeSettings.get(`${c.req.param('owner')}/${c.req.param('repo')}`.toLowerCase())))
  app.get(`${base}/labels`, async (c) => {
    const res = await pulls.client.restOk(await pulls.token(), `/repos/${c.req.param('owner')}/${c.req.param('repo')}/labels?per_page=100`)
    const labels = ((await res.json()) as Label[]).map((l) => ({ name: l.name, color: l.color ?? null }))
    return c.json(labels.sort((a, b) => a.name.localeCompare(b.name)))
  })
  app.get(`${base}/branches`, async (c) => {
    const branches = await pulls.client.branches(await pulls.token(), `${c.req.param('owner')}/${c.req.param('repo')}`)
    return c.json(branches.sort((a, b) => a.localeCompare(b)))
  })
  app.get(`${base}/blobs/:sha`, async (c) => {
    const sha = c.req.param('sha')
    if (!/^[0-9a-f]{40,64}$/.test(sha)) throw badRequest('bad_sha', 'That is not a blob sha.')
    return c.json({ text: await pulls.blob(`${c.req.param('owner')}/${c.req.param('repo')}`, sha) })
  })
  app.get(`${base}/teams`, async (c) => {
    const res = await pulls.client.rest(await pulls.token(), `/orgs/${c.req.param('owner')}/teams?per_page=100`)
    if (res.status === 404) return c.json([])
    const error = ghError(res)
    if (error) throw error
    const teams = ((await res.json()) as Team[]).map((t) => ({ slug: t.slug, name: t.name }))
    return c.json(teams.sort((a, b) => a.name.localeCompare(b.name)))
  })
  app.get(`${base}/mentionable`, async (c) => {
    const data = await pulls.client.graphql<{ repository?: { mentionableUsers?: { nodes?: Array<{ login: string } | null> } } | null }>(
      await pulls.token(),
      'query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { mentionableUsers(first: 100) { nodes { login } } } }',
      { owner: c.req.param('owner'), repo: c.req.param('repo') },
    )
    const logins = (data?.repository?.mentionableUsers?.nodes ?? []).flatMap((n) => (n?.login ? [n.login] : []))
    return c.json(logins.sort((a, b) => a.localeCompare(b)))
  })
  app.get(`${base}/mentions`, async (c) => {
    const query = (c.req.query('q') ?? '').trim().slice(0, MENTION_QUERY_MAX)
    const data = await pulls.client.graphql<{ repository?: { mentionableUsers?: { nodes?: Array<{ login: string; name: string | null } | null> } } | null }>(
      await pulls.token(),
      'query($owner: String!, $repo: String!, $first: Int!, $query: String) { repository(owner: $owner, name: $repo) { mentionableUsers(first: $first, query: $query) { nodes { login name } } } }',
      { owner: c.req.param('owner'), repo: c.req.param('repo'), first: MENTIONS_SHOWN, query: query || null },
    )
    const people = (data?.repository?.mentionableUsers?.nodes ?? []).flatMap((n) => (n?.login ? [{ login: n.login, name: n.name || null }] : []))
    return c.json(people satisfies Mentionable[])
  })
}
