import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export type StubPull = {
  number: number
  title: string
  state: 'open' | 'closed'
  draft?: boolean
  merged_at?: string | null
  head: string
  /** The head's repository, when it isn't the base repo (a fork). */
  headRepo?: string
  updated_at?: string
}

/** A stand-in for github.com and api.github.com, scripted per test. */
export async function stubGitHub() {
  const state = {
    tokenResponses: [] as Array<Record<string, unknown>>,
    validToken: 'gho_test',
    pulls: new Map<string, StubPull[]>(),
    failingRepos: new Set<string>(),
    requests: [] as Array<{ method: string; path: string; auth?: string; body: string }>,
  }
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'x-oauth-scopes': 'repo, read:org, read:user' })
    res.end(JSON.stringify(body))
  }
  const handle = (req: IncomingMessage, res: ServerResponse, body: string) => {
    const url = new URL(req.url ?? '/', 'http://stub')
    state.requests.push({ method: req.method ?? 'GET', path: url.pathname + url.search, auth: req.headers.authorization, body })
    if (url.pathname === '/login/device/code') {
      return send(res, 200, { device_code: 'dev-123', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 })
    }
    if (url.pathname === '/login/oauth/access_token') {
      return send(res, 200, state.tokenResponses.shift() ?? { error: 'authorization_pending' })
    }
    if (req.headers.authorization !== `Bearer ${state.validToken}`) return send(res, 401, { message: 'Bad credentials' })
    if (url.pathname === '/user') return send(res, 200, { login: 'octocat', avatar_url: 'https://avatars/octocat.png' })
    const pulls = /^\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(url.pathname)
    if (pulls) {
      if (state.failingRepos.has(pulls[1]!)) return send(res, 502, { message: 'Bad gateway' })
      const repo = pulls[1]!
      const wantState = url.searchParams.get('state') ?? 'open'
      const wantHead = url.searchParams.get('head')
      const list = (state.pulls.get(repo) ?? []).filter((p) =>
        (wantState === 'all' || p.state === wantState) && (!wantHead || wantHead === `${(p.headRepo ?? repo).split('/')[0]}:${p.head}`))
      return send(res, 200, list.map((p) => ({
        number: p.number,
        title: p.title,
        state: p.state,
        draft: p.draft ?? false,
        merged_at: p.merged_at ?? null,
        html_url: `https://github.com/${pulls[1]}/pull/${p.number}`,
        updated_at: p.updated_at ?? new Date().toISOString(),
        head: { ref: p.head, repo: { full_name: p.headRepo ?? repo } },
        base: { repo: { full_name: repo } },
      })))
    }
    send(res, 404, { message: 'Not Found' })
  }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => handle(req, res, body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    ...state,
    state,
    base,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
