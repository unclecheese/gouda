import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { agentTool, ToolError, type AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { CachedSourceDetail } from '../contract.ts'
import type { LinkedItem } from './context.ts'
import type { SourceProvider } from './provider.ts'

/** What Claude's tools read and post with. */
export type SourceAccess = {
  providers: readonly SourceProvider[]
  /** The items linked to the worktree, from Gouda's copy. */
  linked(worktreeId: string): LinkedItem[]
  /** The connections of `provider`'s that the worktree's project shows items from, with the teams or projects it maps of each. */
  mapped(worktreeId: string, provider: SourceProvider): ReadonlyMap<string, string[]>
  /** The item from Gouda's copy while it's fresh, else read again, or with `refresh`, read again regardless. */
  detail(provider: SourceProvider, connectionId: string, identifier: string, refresh: boolean): Promise<CachedSourceDetail>
  /** Posts a comment on the item. Retrying with the same `idempotencyKey` posts once. */
  comment(provider: SourceProvider, connectionId: string, identifier: string, comment: { body: string; idempotencyKey: string }): Promise<void>
}

const sameIdentifier = (a: string, b: string) => a.toUpperCase() === b.toUpperCase()

const shown = (item: CachedSourceDetail) => ({
  provider: item.provider,
  identifier: item.identifier,
  title: item.title,
  url: item.url,
  ...(item.stale ? { stale: `Gouda couldn't read it again (${item.stale.message}) so this is its copy from ${new Date(item.fetchedAt).toISOString()}.` } : {}),
  detail: item.detail,
})

const identifierInput = z.string().trim().min(1).describe("The issue's identifier, such as ENG-42 for Linear or #142 for Rollbar.")

export function sourceTools(access: SourceAccess): AgentTool[] {
  /** The linked item Claude may comment on, or why not. */
  const commentable = (worktreeId: string, identifier: string): LinkedItem => {
    const linked = access.linked(worktreeId).filter(({ link }) => sameIdentifier(link.identifier, identifier))
    if (!linked.length) throw new ToolError(`${identifier} isn't linked to this worktree. Only the issues linked_issues lists can be commented on.`)
    const found = linked.find(({ provider }) => provider.comment)
    if (!found) throw new ToolError(`Gouda can't comment on ${linked[0]!.provider.label} items.`)
    return found
  }

  return [
    agentTool({
      name: 'linked_issues',
      description: "The issues and errors linked to the current worktree, such as the Linear issue it was started from, each with its state. Read from Gouda's copy.",
      input: z.object({}),
      risk: 'read',
      row: () => ({ verb: 'read', subject: 'linked issues' }),
      handler: (_input, { worktreeId }) => {
        const linked = access.linked(worktreeId)
        if (!linked.length) return 'No issues are linked to this worktree.'
        return linked.map(({ link, provider, item }) => ({
          provider: link.provider,
          identifier: link.identifier,
          title: item?.title ?? link.title,
          url: item?.url ?? link.url,
          ...(item ? { details: provider.summarize(item).details ?? [] } : {}),
        }))
      },
    }),
    agentTool({
      name: 'issue_detail',
      description: "One issue or error in full: for Linear, its description, facts, relations, comments and activity; for Rollbar, its facts, recent occurrences and the newest occurrence's stack trace. A linked issue is read from Gouda's copy unless it's stale or refresh is set; any other is looked up in the sources the worktree's project shows.",
      input: z.object({
        identifier: identifierInput,
        provider: z.string().optional().describe(`The source it's from: ${access.providers.map((p) => p.id).join(' or ')}. Every source when left out.`),
        refresh: z.boolean().optional().describe("Read it from the source again even when Gouda's copy is fresh."),
      }),
      risk: 'read',
      row: ({ identifier }) => ({ verb: 'read', subject: `issue ${identifier}` }),
      handler: async ({ identifier, provider, refresh = false }, { worktreeId }) => {
        const wanted = (p: SourceProvider) => !provider || p.id === provider
        const linked = access.linked(worktreeId).find((l) => wanted(l.provider) && sameIdentifier(l.link.identifier, identifier))
        if (linked) return shown(await access.detail(linked.provider, linked.link.connectionId, linked.link.identifier, refresh))
        let failure: unknown = null
        for (const source of access.providers.filter(wanted)) {
          for (const [connectionId, scopes] of access.mapped(worktreeId, source)) {
            try {
              const item = await access.detail(source, connectionId, identifier, refresh)
              if (source.inScopes(item, scopes)) return shown(item)
            } catch (error) {
              if (!(error instanceof HttpError && error.code === 'not_found')) failure ??= error
            }
          }
        }
        if (failure) throw failure
        throw new ToolError(`There's no issue ${identifier} in this project's sources.`)
      },
    }),
    agentTool({
      name: 'issue_comment',
      description: 'Comments on an issue linked to the current worktree, posting publicly as the user who connected the source. Linear issues only. The user is asked first.',
      input: z.object({
        identifier: identifierInput,
        body: z.string().trim().min(1).describe('The comment, in Markdown.'),
      }),
      risk: 'write',
      approval: 'ask',
      beforeAsk: async ({ identifier }, { worktreeId }) => void commentable(worktreeId, identifier),
      asked: ({ body }) => ({ body }),
      row: ({ identifier }) => ({ verb: 'commented', action: 'comment', subject: `on ${identifier}` }),
      handler: async ({ identifier, body }, { worktreeId, toolCallId }) => {
        const { provider, link } = commentable(worktreeId, identifier)
        await access.comment(provider, link.connectionId, link.identifier, { body, idempotencyKey: toolCallId ?? randomUUID() })
        return `Commented on ${link.identifier}.`
      },
    }),
  ]
}
