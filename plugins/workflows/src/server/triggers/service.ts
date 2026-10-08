import type { Worktree } from '@gouda/protocol/domain.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { JsonValue, LoadedWorkflow, WorkflowListing, WorkflowTriggerOn, WorkflowTriggers, WorkflowTriggersChanged } from '../../contract.ts'
import { resolveWorkflowInputs } from '../definition.ts'
import type { WorkflowRunner } from '../runs/runner.ts'
import type { WorkflowGraph } from '../store.ts'
import { workflowTree } from '../tree.ts'
import { branchMatches, triggerInputs } from './definition.ts'
import { triggerKey, type TriggerStore } from './store.ts'

/** Something that happened in a worktree that a trigger may start a run for. `subject` is what it fires for at most once. */
export type TriggerEvent = { on: WorkflowTriggerOn; worktreeId: string; subject: string; cause: string; event: JsonValue }

/** `github:pr-linked`, as the github plugin publishes it. */
type PrLinked = { worktreeId: string; pr: { number: number; [field: string]: JsonValue } }

/** The bus events triggers listen for, each read as the trigger event it is, or null when it isn't one. */
const SOURCES: Record<string, (payload: never) => TriggerEvent | null> = {
  'github:pr-linked': ({ worktreeId, pr }: PrLinked) =>
    ({ on: 'pr-opened', worktreeId, subject: String(pr.number), cause: `PR #${pr.number} opened`, event: { pr } }),
}

export type TriggerServiceOptions = {
  ctx: Pick<ServiceContext, 'worktrees' | 'events'>
  store: TriggerStore
  runner: WorkflowRunner
  /** The workflows a checkout can run. */
  listing(path: string): WorkflowListing
  /** Why each of a workflow's steps, and its child workflows' steps, can't run on this service. */
  unavailable(workflow: LoadedWorkflow, graph: WorkflowGraph): string[]
}

/**
 * Starts the runs triggers ask for. A trigger fires only while it is switched on for the project and
 * the project isn't paused, on a matching branch, when the workflow can run, has no live run in the
 * worktree, and hasn't fired for the same subject before.
 */
export class TriggerService {
  readonly #options: TriggerServiceOptions

  constructor(options: TriggerServiceOptions) {
    this.#options = options
  }

  /** Listens for the events triggers fire on. Returns the way to stop. */
  listen(): () => void {
    return this.#options.ctx.events.subscribe((channel, payload) => {
      const event = SOURCES[channel]?.(payload as never)
      if (event) this.fire(event).catch((error: unknown) => console.error(error))
    })
  }

  async fire(event: TriggerEvent): Promise<void> {
    const { ctx, store, runner, listing, unavailable } = this.#options
    await runner.reconciled
    let worktree: Worktree
    try {
      worktree = ctx.worktrees.get(event.worktreeId)
    } catch {
      return
    }
    if (worktree.archivedAt != null || worktree.provisioning || store.paused(worktree.projectId)) return
    const enabled = store.enabled(worktree.projectId)
    const loaded = listing(worktree.path)
    for (const workflow of loaded.workflows) {
      const { graph } = workflowTree(workflow, loaded)
      for (const [index, trigger] of (workflow.triggers ?? []).entries()) {
        if (trigger.on !== event.on || !enabled.has(triggerKey(workflow.id, index)) || !branchMatches(trigger, worktree.branch)) continue
        if (unavailable(workflow, graph).length) continue
        const live = runner.state.liveRuns().some((run) => run.worktreeId === worktree.id && run.workflowId === workflow.id)
        const fire = { workflowId: workflow.id, worktreeId: worktree.id, index, subject: event.subject }
        if (live || store.hasFired(fire)) continue
        let inputs
        try {
          inputs = resolveWorkflowInputs(workflow, triggerInputs(trigger, event.event))
        } catch (error) {
          console.error(`${workflow.name} wasn't started for ${event.cause}:`, error instanceof Error ? error.message : error)
          continue
        }
        const runId = runner.start(worktree.id, workflow, inputs, { graph, trigger: { index, on: event.on, cause: event.cause, event: event.event } })
        store.recordFire(fire, runId)
        runner.state.notify({ worktreeId: worktree.id, runId, kind: 'triggered', message: `${workflow.name} started: ${event.cause}` })
      }
    }
  }

  /** The worktree's workflows' triggers, with the project's switches, and why any workflow can't run. */
  triggers(worktree: Worktree): WorkflowTriggers {
    const { store, listing, unavailable } = this.#options
    const enabled = store.enabled(worktree.projectId)
    const loaded = listing(worktree.path)
    return {
      paused: store.paused(worktree.projectId),
      triggers: loaded.workflows.flatMap((workflow) => {
        const problem = unavailable(workflow, workflowTree(workflow, loaded).graph).join('\n') || null
        return (workflow.triggers ?? []).map((trigger, index) => ({
          workflowId: workflow.id,
          index,
          on: trigger.on,
          branches: trigger.branches ?? [],
          enabled: enabled.has(triggerKey(workflow.id, index)),
          problem,
        }))
      }),
    }
  }

  /** Says the project's switches changed, for the renderer and anything that depends on which triggers are on. */
  changed(projectId: string): void {
    this.#options.ctx.events.publish('workflows:triggers-changed', { projectId } satisfies WorkflowTriggersChanged)
  }
}
