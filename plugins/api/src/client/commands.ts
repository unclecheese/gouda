import type { Command, CommandContext } from '@gouda/ui/palette/commands.ts'
import { rankBy } from '@gouda/ui/fuzzy.ts'
import type { ApiRequests } from '../contract.ts'
import type { ApiToolApi } from './api.ts'
import { apiPanel } from './panel.ts'

const live = (ctx: CommandContext) => ctx.worktree != null && ctx.worktree.archivedAt == null && ctx.worktree.provisioning == null

/** New API request starts one in the worktree's API tool, and Find an API request opens one of those it can see. */
export function apiCommands<C extends CommandContext>(deps: { api: ApiToolApi; open(ctx: C): void }): Command<C>[] {
  const panel = (ctx: C) => apiPanel(deps.api, ctx.worktree!.id, ctx.worktree!.projectId)
  return [
    {
      kind: 'action',
      id: 'api.new',
      title: 'New API request',
      keywords: ['http', 'curl', 'endpoint', 'rest'],
      when: live,
      run: (ctx) => {
        panel(ctx).startNew()
        deps.open(ctx)
      },
    },
    {
      kind: 'search',
      id: 'api.find',
      title: 'Find an API request…',
      keywords: ['http', 'saved', 'endpoint', 'rest'],
      placeholder: 'Find a saved request…',
      when: live,
      query: async (text, ctx) => {
        const lists = await deps.api.get<ApiRequests>(`/v1/worktrees/${ctx.worktree!.id}/api/requests`)
        const rows = [...lists.worktree, ...lists.project].map((r) => ({
          id: r.id,
          title: r.name,
          subtitle: r.folder ? `${r.folder}/` : r.worktreeId ? 'this worktree' : undefined,
          badge: r.method,
        }))
        return text.trim() ? rankBy(rows, (r) => [r.title, `${r.subtitle ?? ''}${r.title}`], text) : rows
      },
      select: (item, ctx) => {
        panel(ctx).openById(item.id)
        deps.open(ctx)
      },
    },
  ]
}
