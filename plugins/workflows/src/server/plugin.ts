import { homedir } from 'node:os'
import type { AgentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import type { ChecksSettled, PullWatch, PullWorktrees } from '@gouda/plugin-github/contract.ts'
import { claudeGenerator, type ClaudeGenerator } from '@gouda/server/claude.ts'
import type { ServerPlugin, ServiceContext } from '@gouda/server/service.ts'
import type { LoadedWorkflow, StepKindContribution, WorkflowRunChanged, WorkflowRunNotice, WorkflowValue } from '../contract.ts'
import { DraftStore } from './drafts.ts'
import { loadCommittedWorkflows, loadWorkflowFiles } from './files.ts'
import { builtinStepKinds, registerStepKind, unavailableSteps, validationCatalog } from './kinds.ts'
import { runActionRoutes } from './run-actions.ts'
import { startRun, type RunStarter } from './start.ts'
import { workflowRoutes } from './routes.ts'
import { handoffNotes, type HandoffNotes } from './runs/handoffs.ts'
import type { ChildRuns } from './runs/children.ts'
import { Isolation } from './runs/isolation.ts'
import { WorkflowRunner } from './runs/runner.ts'
import { agentStep } from './steps/agent.ts'
import { ciLoopStep } from './steps/ci-loop.ts'
import { decideStep } from './steps/decide.ts'
import { humanGate } from './steps/gate.ts'
import { ifStep } from './steps/if.ts'
import { policyStep, type ChecksSettledListener, type ChecksSource } from './steps/policy.ts'
import { WorkflowStore, type WorkflowGraph } from './store.ts'
import { triggerRoutes } from './triggers/routes.ts'
import { Scheduler } from './triggers/scheduler.ts'
import { TriggerService } from './triggers/service.ts'
import { TriggerStore } from './triggers/store.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { ARCHIVE_KIND, archiveStep, deferredArchives, type ArchiveServices } from './steps/archive.ts'
import { CHECKOUT_KIND, checkoutStep, type CheckoutServices } from './steps/checkout.ts'
import { notifyStep, type NotifyServices } from './steps/notify.ts'
import { closeFinishedRunSessions, RUN_SESSIONS_KEPT_MS, type RunSessions } from './runs/session-sweep.ts'

/** How often finished runs' sessions are looked for to close. */
const RUN_SESSION_SWEEP_MS = 15 * 60_000

export type WorkflowsPluginOptions = {
  /** The folder whose `.gouda/workflows` holds personal workflows. Defaults to the home folder. */
  home?: string
  /**
   * The github plugin's checks, which `gate-policy` and `ci-loop` read and `checks-failed` and `pr-conflicted`
   * triggers watch, and its pull requests' worktrees, which `gouda:checkout-pr` and `review-requested` triggers
   * check out. Without it, those kinds can't run and those triggers never fire.
   */
  github?: ChecksSource & PullWatch & Partial<PullWorktrees>
  /** How long `ci-loop` waits between reads of checks that are still running. */
  checksPollMs?: number
  /**
   * How long `ci-loop` waits for checks to appear, or for a fix to be pushed, before it reads on, and
   * how long a waiting `gate-policy` gives a pull request, or a new head commit, to show checks.
   */
  checksGraceMs?: number
  /** How often a waiting `gate-policy` reads checks that the github plugin's watch hasn't said settled. */
  gatePollMs?: number
  /** Runs the steps that ask Claude, and stops their sessions when a run ends. Without it, a workflow with one can be listed but not run. */
  agents?: Pick<AgentsPlugin, 'executeTurn' | 'stopRunSessions'> & Partial<RunSessions>
  /** How long a finished run's sessions stay open as tabs. */
  runSessionsKeptMs?: number
  /** How often finished runs' sessions are looked for to close. */
  runSessionSweepMs?: number
  /** Where each run's handoff note is kept. Without it, runs keep no handoff note. */
  notes?: HandoffNotes
  /** Asks Claude to write or revise a workflow in the editor. Defaults to the Claude CLI; tests answer from a script. */
  claude?: ClaudeGenerator
  /** The clock schedules run by. Defaults to the system's; tests move it themselves. */
  now?: () => number
  /** How often the scheduler looks for due slots. */
  scheduleTickMs?: number
}

export type WorkflowsPlugin = ServerPlugin & {
  /** Adds another plugin's step kind. Its id is `<pluginId>:<entryId>`, the way a workflow file names it. */
  register(id: string, contribution: StepKindContribution): void
  /** Says so when a workflow run is live in the worktree, or one of a live run's steps works in it as a worktree of its own. */
  busy(worktreeId: string): string | null
  /**
   * Starts a workflow in the worktree by its id or file name, as `POST /v1/worktrees/:id/workflow-runs` does, and answers
   * with the run's id. With `pr`, an input `for` a pull request that `inputs` leaves out takes its number. One whose
   * steps read `${pr.number}` is refused in a worktree with no pull request.
   */
  start(worktreeId: string, workflow: string, inputs?: Record<string, WorkflowValue>, pr?: number | null): Promise<string>
}

export function workflowsPlugin(options: WorkflowsPluginOptions = {}): WorkflowsPlugin {
  // The runner starts child runs, and exists once the service starts, as does the bus a gate hears checks settle on.
  let children: ChildRuns | undefined
  let started: WorkflowRunner | undefined
  let events: ServiceContext['events'] | undefined
  let notifying: NotifyServices | undefined
  const onChecksSettled: ChecksSettledListener = (worktreeId, listener) => events!.subscribe((channel, payload) => {
    if (channel === 'github:checks-settled' && (payload as ChecksSettled).worktreeId === worktreeId) listener()
  })
  const kinds = builtinStepKinds({
    'gate-human': humanGate,
    if: ifStep,
    workflow: (ctx) => children!.runSingle(ctx),
    'for-each': (ctx) => children!.runEach(ctx),
    ...(options.github ? { 'gate-policy': policyStep(options.github, onChecksSettled, { pollMs: options.gatePollMs, graceMs: options.checksGraceMs }) } : {}),
    ...(options.agents ? { agent: agentStep(options.agents), decide: decideStep(options.agents) } : {}),
    ...(options.github && options.agents ? { 'ci-loop': ciLoopStep(options.github, options.agents, { pollMs: options.checksPollMs, graceMs: options.checksGraceMs }) } : {}),
  })
  let starter: RunStarter | null = null
  let archiving: ArchiveServices | null = null
  let checkingOut: CheckoutServices | null = null
  registerStepKind(kinds, 'gouda:notify', notifyStep(() => notifying))
  registerStepKind(kinds, ARCHIVE_KIND, archiveStep(() => archiving))
  registerStepKind(kinds, CHECKOUT_KIND, checkoutStep(() => checkingOut))
  return {
    id: 'workflows',
    register: (id, contribution) => registerStepKind(kinds, id, contribution),
    start: (worktreeId, workflow, inputs, pr) => {
      if (!starter) throw new Error('The workflows plugin has not started.')
      return startRun(starter, worktreeId, workflow, inputs, pr)
    },
    busy: (worktreeId) => {
      const state = started?.state
      const working = state?.liveRuns().some((run) => run.worktreeId === worktreeId || state.steps(run.id).some((step) => step.worktreeId === worktreeId))
      return working ? 'A workflow run is working in this worktree.' : null
    },
    init(ctx) {
      events = ctx.events
      notifying = { events: ctx.events, worktrees: ctx.worktrees }
      const store = new WorkflowStore(ctx.dataDir)
      const runner = new WorkflowRunner(store, ctx.events, kinds, handoffNotes(options.notes), options.agents, new Isolation(ctx))
      children = runner.children
      started = runner
      // A run waiting on a person can wait for hours; one polling checks at a policy gate is still running.
      ctx.keepAwakeWhile(() => runner.state.liveRuns().some((run) => run.status !== 'gated'), ['workflows:run-changed'])
      const home = options.home ?? homedir()
      const triggerStore = new TriggerStore(ctx.dataDir)
      const drafts = new DraftStore(ctx.dataDir)
      const listing = (path: string) => loadWorkflowFiles(path, home, validationCatalog(kinds))
      starter = { ctx, kinds, runner, listing }
      const unavailable = (workflow: LoadedWorkflow, graph: WorkflowGraph) => unavailableSteps(workflow, kinds, graph)
      const scheduler = new Scheduler({
        ctx,
        store: triggerStore,
        runner,
        committed: (project, ref) => loadCommittedWorkflows(ctx.git, project.repoPath, ref, home, validationCatalog(kinds)),
        unavailable,
        now: options.now,
        tickMs: options.scheduleTickMs,
      })
      const github = options.github
      const pullWorktree = github?.pullWorktree && (async (projectId: string, number: number) => {
        const found = await github.pullWorktree!(projectId, number)
        const provisioned = await ctx.worktreeOps.provisioned(found.worktree.id)
        if (provisioned.status === 'failed') throw new Error(`${found.worktree.name} couldn’t be set up: ${provisioned.error}`)
        return { ...found, worktree: provisioned.worktree }
      })
      checkingOut = pullWorktree ? { worktrees: ctx.worktrees, pullWorktree } : null
      const triggers = new TriggerService({
        ctx,
        store: triggerStore,
        runner,
        checks: options.github,
        listing,
        unavailable,
        scheduled: (project) => scheduler.listing(project),
        schedule: (key, trigger, on, onDefaultBranch) => scheduler.standing(key, trigger, on, onDefaultBranch),
        ...(pullWorktree ? { pullWorktree: async (projectId: string, number: number) => (await pullWorktree(projectId, number)).worktree } : {}),
      })
      const stopTriggers = triggers.listen()
      let stopScheduler = () => {}
      ctx.onClose(() => {
        stopTriggers()
        stopScheduler()
        runner.stop()
        store.close()
        triggerStore.close()
        drafts.close()
      })
      ctx.onQuitConcerns(async () => ({
        runs: runner.state.liveRootRuns().map((run) => ({ id: run.id, name: run.name })),
        schedules: await scheduler.armed(),
      }))
      ctx.onArchive((worktree) => runner.cancelWorktreeRuns(worktree.id, 'The worktree was archived.'))
      const treeOf = (rootRunId: string) => [rootRunId, ...runner.state.descendants(rootRunId)]
      archiving = {
        worktrees: ctx.worktrees,
        uncommitted: async (worktree) => {
          const status = await ctx.git.status(worktree.path).catch(() => null)
          return status?.dirty ? status.modified + status.untracked : 0
        },
        archive: (worktreeId, force) => ctx.worktreeOps.archive(worktreeId, { force }),
        inTree: (run) => new Set(treeOf(run.rootRunId ?? run.id).flatMap((id) => [runner.state.run(id)?.worktreeId, ...runner.state.steps(id).map((step) => step.worktreeId)]).filter((id): id is string => !!id)),
      }
      // A worktree an archive step left for later goes once its run's whole tree has finished done.
      const stopArchives = ctx.events.subscribe((channel, payload) => {
        if (channel !== 'workflows:run-changed') return
        const { runId, rootRunId, status } = payload as WorkflowRunChanged
        if (status !== 'done' || runId !== rootRunId) return
        for (const [worktreeId, force] of deferredArchives(treeOf(runId).flatMap((id) => runner.state.steps(id)))) {
          const name = ctx.worktrees.get(worktreeId).name
          void ctx.worktreeOps.archive(worktreeId, { force }).catch((error) =>
            ctx.events.publish('workflows:notice', { worktreeId, runId, kind: 'run-failed', message: `Couldn’t archive ${name}: ${messageOf(error)}` } satisfies WorkflowRunNotice))
        }
      })
      ctx.onClose(stopArchives)

      const agents = options.agents
      if (agents?.openRunSessions && agents.closeRunSessions) {
        const sessions: RunSessions = { openRunSessions: agents.openRunSessions, closeRunSessions: agents.closeRunSessions }
        let sweeping: Promise<void> = Promise.resolve()
        const sweep = () => {
          sweeping = closeFinishedRunSessions(sessions, (runId) => runner.state.run(runId), options.runSessionsKeptMs ?? RUN_SESSIONS_KEPT_MS).catch((error: unknown) => console.error(error))
        }
        const every = options.runSessionSweepMs ?? RUN_SESSION_SWEEP_MS
        const firstSweep = setTimeout(sweep, Math.min(every, 60_000)).unref()
        const sweeps = setInterval(sweep, every).unref()
        ctx.onClose(async () => {
          clearTimeout(firstSweep)
          clearInterval(sweeps)
          await sweeping
        })
      }
      ctx.onDelete((worktree) => {
        runner.deleteWorktreeRuns(worktree.id)
        drafts.removeWorktree(worktree.id)
      })
      workflowRoutes(ctx, { kinds, runner, drafts, home, claude: options.claude ?? claudeGenerator(ctx.env, () => ctx.settings.get().claudePath) })
      runActionRoutes(ctx, runner)
      triggerRoutes(ctx, { triggers, store: triggerStore, scheduler, runner })
      // After every plugin listed before this one has started, so a contributed kind's handler is ready to run.
      void runner.reconcile()
      stopScheduler = scheduler.start()
    },
  }
}
