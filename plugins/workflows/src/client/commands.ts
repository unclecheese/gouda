import { fuzzyScore } from '@gouda/ui/fuzzy.ts'
import type { Command, CommandContext, SearchItem } from '@gouda/ui/palette/commands.ts'
import type { LoadedWorkflow, WorkflowListing } from '../contract.ts'
import type { WorkflowsApi } from './api.ts'

/** The catalogue's rows best first, ties in listing order. A file that can't be read is a row that can't be picked. */
function rankWorkflows(listing: WorkflowListing, query: string): SearchItem[] {
  const q = query.trim()
  const items: SearchItem[] = [
    ...listing.workflows.map((workflow) => ({ id: workflow.id, title: workflow.name })),
    ...listing.errors.map((error) => ({ id: error.id, title: error.file, subtitle: error.message, badge: "Can't read", disabled: true })),
  ]
  if (!q) return items
  return items
    .flatMap((item, at) => {
      const score = fuzzyScore(q, item.title)
      return score === null ? [] : [{ item, at, score }]
    })
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .map(({ item }) => item)
}

/**
 * The Workflows palette commands. Start workflow… lists the worktree's catalogue once per opening,
 * and picking one hands it to `start`, which asks for its inputs.
 */
export function workflowCommands<C extends CommandContext>(deps: { api: Pick<WorkflowsApi, 'get'>; start(ctx: C, workflow: LoadedWorkflow): void }): Command<C>[] {
  const listings = new WeakMap<C, Promise<WorkflowListing>>()
  const listing = (ctx: C) => {
    let loaded = listings.get(ctx)
    if (!loaded) listings.set(ctx, (loaded = deps.api.get<WorkflowListing>(`/v1/worktrees/${encodeURIComponent(ctx.worktree!.id)}/workflows`)))
    return loaded
  }
  return [
    {
      kind: 'search',
      id: 'workflows.start',
      title: 'Start workflow…',
      keywords: ['run', 'workflows'],
      placeholder: 'Start workflow…',
      when: (ctx) => ctx.worktree != null && !ctx.worktree.archivedAt,
      query: async (text, ctx) => rankWorkflows(await listing(ctx), text),
      select: async (item, ctx) => {
        const workflow = (await listing(ctx)).workflows.find((w) => w.id === item.id)
        if (!workflow) throw new Error('That workflow is gone.')
        deps.start(ctx, workflow)
      },
    },
  ]
}
