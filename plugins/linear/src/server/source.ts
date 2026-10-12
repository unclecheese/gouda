import { HttpError } from '@gouda/server/http.ts'
import type { SourceProvider } from '@gouda/plugin-sources/server/provider.ts'
import { linearQuery } from './client.ts'
import { compareIssues, issueItem, issuesFilter, ISSUES_QUERY, myIssuesFilter, scopesOf, SCOPES_QUERY, type IssuesData, type ScopesData } from './issues.ts'

const VIEWER_QUERY = 'query Viewer { viewer { name organization { name } } }'

type Viewer = { viewer: { name: string; organization: { name: string } } | null }

export type LinearSourceOptions = {
  apiBase?: string
}

export function linearSource(options: LinearSourceOptions = {}): SourceProvider {
  const apiBase = options.apiBase ?? 'https://api.linear.app'
  return {
    id: 'linear',
    label: 'Linear',
    fields: [{ id: 'key', label: 'Personal API key', placeholder: 'lin_api_…', secret: true }],
    hint: 'Linear → Settings → Security & access → Personal API keys. You can connect more than one workspace.',
    async validate({ key }) {
      const { viewer } = await linearQuery<Viewer>(apiBase, key!, VIEWER_QUERY)
      // An application's token has no viewer.
      if (!viewer) throw new HttpError(422, 'not_personal_key', "That key isn't a person's. Use a personal API key.")
      return { secret: key!, label: `Linear · ${viewer.organization.name}`, account: viewer.name }
    },
    async scopes(conn) {
      return scopesOf(await linearQuery<ScopesData>(apiBase, conn.secret, SCOPES_QUERY))
    },
    async list(conn, scopes, query) {
      const { issues } = await linearQuery<IssuesData>(apiBase, conn.secret, ISSUES_QUERY, { filter: issuesFilter(scopes, query) })
      return issues.nodes.map((node) => issueItem(conn.id, node))
    },
    async mine(conn, scopes) {
      const { issues } = await linearQuery<IssuesData>(apiBase, conn.secret, ISSUES_QUERY, { filter: myIssuesFilter(scopes) })
      return issues.nodes.map((node) => issueItem(conn.id, node))
    },
    compare: compareIssues,
  }
}
