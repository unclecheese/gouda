import { homedir } from 'node:os'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { WorkflowListing } from '../contract.ts'
import { loadWorkflowFiles } from './files.ts'
import { builtinStepKinds, validationCatalog } from './kinds.ts'

export type WorkflowsPluginOptions = {
  /** The folder whose `.gouda/workflows` holds personal workflows. Defaults to the home folder. */
  home?: string
}

export function workflowsPlugin(options: WorkflowsPluginOptions = {}): ServerPlugin {
  const kinds = builtinStepKinds()
  return {
    id: 'workflows',
    init(ctx) {
      const home = options.home ?? homedir()

      ctx.app.get('/v1/worktrees/:id/workflows', (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        return c.json(loadWorkflowFiles(worktree.path, home, validationCatalog(kinds)) satisfies WorkflowListing)
      })
    },
  }
}
