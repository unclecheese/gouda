import { rankBy } from '@gouda/ui/fuzzy.ts'
import { oncePerOpening, type Command, type CommandContext, type SearchItem } from '@gouda/ui/palette/commands.ts'
import type { LoadedWorkflow, WorkflowListing, WorkflowRef } from '../contract.ts'
import type { WorkflowsApi } from './api.ts'
import { LAYER } from './layers.ts'

/** The catalogue's rows best first, ties in listing order. A file that can't be read is a row that can't be picked. */
function rankWorkflows(listing: WorkflowListing, query: string): SearchItem[] {
  const items: SearchItem[] = [
    ...listing.workflows.map((workflow) => ({ id: workflow.id, title: workflow.name })),
    ...listing.errors.map((error) => ({ id: error.id, title: error.file, subtitle: error.message, badge: "Can't read", disabled: true })),
  ]
  return rankBy(items, (item) => item.title, query.trim())
}

/** Every workflow file the worktree sees, best first, ties in listing order. A file that can't be read is badged, and can still be opened to fix. */
function rankFiles(listing: WorkflowListing, query: string): SearchItem[] {
  const items: SearchItem[] = [
    ...listing.workflows.map((workflow) => ({ id: workflow.id, title: workflow.name, subtitle: `${workflow.file}.toml · ${LAYER[workflow.layer].label}` })),
    ...listing.errors.map((error) => ({ id: error.id, title: error.file, subtitle: `${error.file}.toml · ${LAYER[error.layer].label}`, badge: "Can't read" })),
  ]
  return rankBy(items, (item) => item.title, query.trim())
}

/**
 * The Workflows palette commands. Start workflow… lists the worktree's catalogue once per opening,
 * and picking one hands it to `start`, which asks for its inputs. New workflow… hands over to
 * `create`, which asks where it goes and what it's called, and Edit workflow… hands the file picked to `edit`.
 */
export function workflowCommands<C extends CommandContext>(deps: {
  api: Pick<WorkflowsApi, 'get'>
  start(ctx: C, workflow: LoadedWorkflow): void
  create(ctx: C): void
  edit(ctx: C, ref: WorkflowRef): void
}): Command<C>[] {
  const listing = oncePerOpening((ctx: C) => deps.api.get<WorkflowListing>(`/v1/worktrees/${encodeURIComponent(ctx.worktree!.id)}/workflows`))
  const live = (ctx: C) => ctx.worktree != null && !ctx.worktree.archivedAt
  return [
    {
      kind: 'search',
      id: 'workflows.start',
      title: 'Start workflow…',
      keywords: ['run', 'workflows'],
      placeholder: 'Start workflow…',
      when: live,
      query: async (text, ctx) => rankWorkflows(await listing(ctx), text),
      select: async (item, ctx) => {
        const workflow = (await listing(ctx)).workflows.find((w) => w.id === item.id)
        if (!workflow) throw new Error('That workflow is gone.')
        deps.start(ctx, workflow)
      },
    },
    {
      kind: 'action',
      id: 'workflows.new',
      title: 'New workflow…',
      keywords: ['create', 'workflows'],
      when: live,
      run: (ctx) => deps.create(ctx),
    },
    {
      kind: 'search',
      id: 'workflows.edit',
      title: 'Edit workflow…',
      keywords: ['open', 'workflows', 'toml'],
      placeholder: 'Edit workflow…',
      when: live,
      query: async (text, ctx) => rankFiles(await listing(ctx), text),
      select: async (item, ctx) => {
        const { workflows, errors } = await listing(ctx)
        const file = [...workflows, ...errors].find((candidate) => candidate.id === item.id)
        if (!file) throw new Error('That workflow is gone.')
        deps.edit(ctx, { layer: file.layer, file: file.file })
      },
    },
  ]
}
