import type { ServiceContext } from '@gouda/server/service.ts'
import { badRequest } from '@gouda/server/http.ts'
import type { PullService } from './pulls.ts'

/** The pull a route names, as the mirror keys it: lower-case `owner/name` and a number. */
export function pullOf(c: { req: { param(name: string): string | undefined } }): { repo: string; number: number } {
  const number = Number(c.req.param('number'))
  if (!Number.isInteger(number) || number <= 0) throw badRequest('bad_number', 'That is not a pull request number.')
  return { repo: `${c.req.param('owner')}/${c.req.param('repo')}`.toLowerCase(), number }
}

export function pullRoutes(ctx: ServiceContext, pulls: PullService): void {
  const { app } = ctx
  const base = '/v1/github/repos/:owner/:repo/pulls/:number'
  app.get(base, async (c) => {
    const { repo, number } = pullOf(c)
    return c.json(await pulls.detail(repo, number, { force: c.req.query('force') === '1' }))
  })
}
