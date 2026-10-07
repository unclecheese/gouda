import { homedir } from 'node:os'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { StepKindContribution } from '../contract.ts'
import { builtinStepKinds, registerStepKind } from './kinds.ts'
import { runActionRoutes } from './run-actions.ts'
import { workflowRoutes } from './routes.ts'
import { WorkflowRunner } from './runs/runner.ts'
import { humanGate } from './steps/gate.ts'
import { WorkflowStore } from './store.ts'

export type WorkflowsPluginOptions = {
  /** The folder whose `.gouda/workflows` holds personal workflows. Defaults to the home folder. */
  home?: string
}

export type WorkflowsPlugin = ServerPlugin & {
  /** Adds another plugin's step kind. Its id is `<pluginId>:<entryId>`, the way a workflow file names it. */
  register(id: string, contribution: StepKindContribution): void
}

export function workflowsPlugin(options: WorkflowsPluginOptions = {}): WorkflowsPlugin {
  const kinds = builtinStepKinds({ 'gate-human': humanGate })
  return {
    id: 'workflows',
    register: (id, contribution) => registerStepKind(kinds, id, contribution),
    init(ctx) {
      const store = new WorkflowStore(ctx.dataDir)
      const runner = new WorkflowRunner(store, ctx.events, kinds)
      ctx.onClose(() => {
        runner.stop()
        store.close()
      })
      ctx.onArchive((worktree) => runner.cancelWorktreeRuns(worktree.id, 'The worktree was archived.'))
      ctx.onDelete((worktree) => runner.deleteWorktreeRuns(worktree.id))
      workflowRoutes(ctx, { kinds, runner, home: options.home ?? homedir() })
      runActionRoutes(ctx, runner)
      // After every plugin listed before this one has started, so a contributed kind's handler is ready to run.
      void runner.reconcile()
    },
  }
}
