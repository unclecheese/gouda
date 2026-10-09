import { exec } from '@gouda/server/exec.ts'
import { badRequest } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { Label, PullConflicts, RunJob } from '../contract.ts'
import { failure, ghError, notLoaded } from './errors.ts'
import { detailResource, type PullService } from './pulls.ts'

type RouteContext = { req: { param(name: string): string | undefined; json(): Promise<unknown>; query(name: string): string | undefined } }

const MERGE_METHODS = new Set(['merge', 'squash', 'rebase'])

/** The pull a route names, as the mirror keys it: lower-case `owner/name` and a number. */
export function pullOf(c: RouteContext): { repo: string; number: number } {
  const number = Number(c.req.param('number'))
  if (!Number.isInteger(number) || number <= 0) throw badRequest('bad_number', 'That is not a pull request number.')
  return { repo: `${c.req.param('owner')}/${c.req.param('repo')}`.toLowerCase(), number }
}

export const bodyOf = async (c: RouteContext) => ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>

const mergeMethod = (body: Record<string, unknown>) => {
  const method = body.method ?? 'merge'
  if (typeof method !== 'string' || !MERGE_METHODS.has(method)) throw badRequest('bad_request', 'Unknown merge method.')
  return method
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

/** The mirrored pull a write acts on, with the token to act as. */
export async function writeTarget(pulls: PullService, c: RouteContext) {
  const { repo, number } = pullOf(c)
  const ref = pulls.mirror.ref(repo, number)
  if (!ref) throw notLoaded('node_id_unknown')
  return { repo, number, ref, token: await pulls.token() }
}

export function pullRoutes(ctx: ServiceContext, pulls: PullService): void {
  const { app } = ctx
  const base = '/v1/github/repos/:owner/:repo/pulls/:number'
  const done = <T>(repo: string, number: number, result: T) => {
    pulls.synced(repo, number)
    return result
  }
  const flip = async (c: RouteContext, mutation: string, patch: { draft?: boolean; autoMergeEnabled?: boolean }) => {
    const { repo, number, ref, token } = await writeTarget(pulls, c)
    await pulls.client.graphql(token, mutation, { id: ref.nodeId })
    pulls.mirror.update(repo, number, patch)
    return done(repo, number, patch)
  }

  app.get(base, async (c) => {
    const { repo, number } = pullOf(c)
    return c.json(await pulls.detail(repo, number, { force: c.req.query('force') === '1' }))
  })

  app.post(`${base}/merge`, async (c) => {
    const method = mergeMethod(await bodyOf(c))
    const { repo, number, token } = await writeTarget(pulls, c)
    const res = await pulls.client.rest(token, `/repos/${repo}/pulls/${number}/merge`, { method: 'PUT', body: { merge_method: method } })
    if (res.status === 405 || res.status === 409) throw failure(409, 'merge_failed')
    const error = ghError(res)
    if (error) throw error
    pulls.mirror.update(repo, number, { state: 'merged' })
    return c.json(done(repo, number, { state: 'merged' }))
  })

  app.post(`${base}/auto-merge`, async (c) => {
    const method = mergeMethod(await bodyOf(c))
    const { repo, number, ref, token } = await writeTarget(pulls, c)
    await pulls.client.graphql(
      token,
      'mutation($id:ID!,$m:PullRequestMergeMethod!){ enablePullRequestAutoMerge(input:{pullRequestId:$id, mergeMethod:$m}){ clientMutationId } }',
      { id: ref.nodeId, m: method.toUpperCase() },
      () => failure(422, 'auto_merge_not_allowed'),
    )
    pulls.mirror.update(repo, number, { autoMergeEnabled: true })
    return c.json(done(repo, number, { autoMergeEnabled: true }))
  })

  app.delete(`${base}/auto-merge`, async (c) =>
    c.json(await flip(c, 'mutation($id:ID!){ disablePullRequestAutoMerge(input:{pullRequestId:$id}){ clientMutationId } }', { autoMergeEnabled: false })))

  app.post(`${base}/draft`, async (c) => {
    const draft = (await bodyOf(c)).draft === true
    const mutation = draft
      ? 'mutation($id:ID!){ convertPullRequestToDraft(input:{pullRequestId:$id}){ clientMutationId } }'
      : 'mutation($id:ID!){ markPullRequestReadyForReview(input:{pullRequestId:$id}){ clientMutationId } }'
    return c.json(await flip(c, mutation, { draft }))
  })

  for (const action of ['close', 'reopen'] as const) {
    app.post(`${base}/${action}`, async (c) => {
      const state = action === 'close' ? 'closed' : 'open'
      const { repo, number, token } = await writeTarget(pulls, c)
      await pulls.client.restOk(token, `/repos/${repo}/pulls/${number}`, { method: 'PATCH', body: { state } })
      pulls.mirror.update(repo, number, { state })
      return c.json(done(repo, number, { state }))
    })
  }

  const text = async (c: RouteContext, field: string) => {
    const value = (await bodyOf(c))[field]
    if (typeof value !== 'string' || !value.trim()) throw badRequest(`empty_${field}`, `A ${field} is required.`)
    return value.trim()
  }
  const comment = async (c: RouteContext) => text(c, 'body').catch(() => {
    throw badRequest('empty_body', 'Write something first.')
  })
  const setLabels = async (repo: string, number: number, res: Response) => {
    const labels = ((await res.json()) as Label[]).map((l) => ({ name: l.name, color: l.color ?? null }))
    pulls.mirror.replaceLabels(repo, number, labels)
    return done(repo, number, labels)
  }
  app.post(`${base}/labels`, async (c) => {
    const name = await text(c, 'name')
    const { repo, number, token } = await writeTarget(pulls, c)
    return c.json(await setLabels(repo, number, await pulls.client.restOk(token, `/repos/${repo}/issues/${number}/labels`, { method: 'POST', body: { labels: [name] } })))
  })
  app.delete(`${base}/labels/:name`, async (c) => {
    const { repo, number, token } = await writeTarget(pulls, c)
    return c.json(await setLabels(repo, number, await pulls.client.restOk(token, `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(c.req.param('name'))}`, { method: 'DELETE' })))
  })

  const setReviewers = async (repo: string, number: number, res: Response) => {
    const logins = ((await res.json()) as { requested_reviewers?: Array<{ login: string }> }).requested_reviewers?.map((u) => u.login) ?? []
    pulls.mirror.replaceReviewers(repo, number, logins)
    return done(repo, number, logins)
  }
  app.post(`${base}/requested-reviewers`, async (c) => {
    const login = await text(c, 'login')
    const { repo, number, token } = await writeTarget(pulls, c)
    return c.json(await setReviewers(repo, number, await pulls.client.restOk(token, `/repos/${repo}/pulls/${number}/requested_reviewers`, { method: 'POST', body: { reviewers: [login] } })))
  })
  app.delete(`${base}/requested-reviewers/:login`, async (c) => {
    const { repo, number, token } = await writeTarget(pulls, c)
    return c.json(await setReviewers(repo, number, await pulls.client.restOk(token, `/repos/${repo}/pulls/${number}/requested_reviewers`, { method: 'DELETE', body: { reviewers: [c.req.param('login')] } })))
  })

  app.post(`${base}/comments`, async (c) => {
    const body = await comment(c)
    const { repo, number, token } = await writeTarget(pulls, c)
    const res = await pulls.client.restOk(token, `/repos/${repo}/issues/${number}/comments`, { method: 'POST', body: { body }, accept: 'application/vnd.github.full+json' })
    const made = (await res.json()) as { node_id: string; user: { login: string } | null; body_html?: string; created_at: string }
    const added = { id: made.node_id, author: made.user?.login ?? null, body: made.body_html ?? body, createdAt: Date.parse(made.created_at) }
    pulls.mirror.addComment(repo, number, added)
    return c.json(done(repo, number, added))
  })

  app.post(`${base}/reviews`, async (c) => {
    const { event, body } = await bodyOf(c)
    if (event !== 'APPROVE' && event !== 'REQUEST_CHANGES' && event !== 'COMMENT') throw badRequest('bad_request', 'Unknown review verdict.')
    const trimmed = typeof body === 'string' ? body.trim() : ''
    if (event !== 'APPROVE' && !trimmed) throw badRequest('body_required', 'Say what needs to change.')
    const { repo, number, token } = await writeTarget(pulls, c)
    await pulls.client.restOk(token, `/repos/${repo}/pulls/${number}/reviews`, { method: 'POST', body: { event, body: trimmed } })
    pulls.mirror.invalidate(detailResource(repo, number))
    return c.json(done(repo, number, { ok: true }))
  })

  const afterWrite = (repo: string, number: number) => {
    pulls.mirror.invalidate(detailResource(repo, number))
    return done(repo, number, { ok: true })
  }

  app.post(`${base}/runs/:runId/rerun`, async (c) => {
    const runId = Number(c.req.param('runId'))
    if (!Number.isInteger(runId) || runId <= 0) throw badRequest('bad_id', 'That is not a run or job id.')
    const { repo, number, token } = await writeTarget(pulls, c)
    await pulls.client.restOk(token, `/repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`, { method: 'POST' })
    return c.json(afterWrite(repo, number))
  })

  app.post(`${base}/review-comments`, async (c) => {
    const body = await comment(c)
    const { path, line, side = 'RIGHT' } = await bodyOf(c)
    if (typeof path !== 'string' || !path || !Number.isInteger(line) || (line as number) <= 0 || (side !== 'LEFT' && side !== 'RIGHT')) {
      throw badRequest('bad_request', 'A line comment needs a path, a line and a side.')
    }
    const { repo, number, ref, token } = await writeTarget(pulls, c)
    if (!ref.headSha) throw notLoaded('head_sha_unknown')
    await pulls.client.restOk(token, `/repos/${repo}/pulls/${number}/comments`, { method: 'POST', body: { body, commit_id: ref.headSha, path, line, side } })
    return c.json(afterWrite(repo, number))
  })

  app.post(`${base}/review-comments/:commentId/replies`, async (c) => {
    const body = await comment(c)
    const commentId = Number(c.req.param('commentId'))
    if (!Number.isInteger(commentId) || commentId <= 0) throw badRequest('bad_request', 'That is not a review comment.')
    const { repo, number, token } = await writeTarget(pulls, c)
    await pulls.client.restOk(token, `/repos/${repo}/pulls/${number}/comments/${commentId}/replies`, { method: 'POST', body: { body } })
    return c.json(afterWrite(repo, number))
  })

  app.post(`${base}/threads/:threadId/resolve`, async (c) => {
    const resolved = (await bodyOf(c)).resolved === true
    const threadId = c.req.param('threadId')
    const { repo, number, token } = await writeTarget(pulls, c)
    const field = resolved ? 'resolveReviewThread' : 'unresolveReviewThread'
    await pulls.client.graphql(token, `mutation($id:ID!){ ${field}(input:{threadId:$id}){ thread { id } } }`, { id: threadId })
    pulls.mirror.setThreadResolved(repo, number, threadId, resolved)
    return c.json(done(repo, number, { resolved }))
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
    const checkout = ctx.projects.list().find((p) => p.githubRepo?.toLowerCase() === repo)?.repoPath
    const baseRef = c.req.query('base') || pulls.mirror.read(repo, number)?.pull?.baseRef || ''
    if (!checkout || !isValidRef(baseRef)) return c.json(unavailable)
    const env = { ...ctx.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
    const refs = { base: `refs/gouda/conflict/${number}/base`, head: `refs/gouda/conflict/${number}/head` }
    const fetched = await exec('git', ['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${baseRef}:${refs.base}`, `+refs/pull/${number}/head:${refs.head}`], { cwd: checkout, env })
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

/** Repo-wide lists the label, reviewer and base branch pickers choose from. */
export function repoRoutes(ctx: ServiceContext, pulls: PullService): void {
  const { app } = ctx
  const base = '/v1/github/repos/:owner/:repo'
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
  app.get(`${base}/mentionable`, async (c) => {
    const data = await pulls.client.graphql<{ repository?: { mentionableUsers?: { nodes?: Array<{ login: string } | null> } } | null }>(
      await pulls.token(),
      'query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { mentionableUsers(first: 100) { nodes { login } } } }',
      { owner: c.req.param('owner'), repo: c.req.param('repo') },
    )
    const logins = (data?.repository?.mentionableUsers?.nodes ?? []).flatMap((n) => (n?.login ? [n.login] : []))
    return c.json(logins.sort((a, b) => a.localeCompare(b)))
  })
}
