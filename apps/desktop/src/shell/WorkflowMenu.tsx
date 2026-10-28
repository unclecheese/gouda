import { createSignal, Show } from 'solid-js'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { SourceItemKey } from '@gouda/plugin-sources/contract.ts'
import type { LoadedWorkflow, WorkflowInputFor, WorkflowListing, WorkflowValue } from '@gouda/plugin-workflows/contract.ts'
import { startRun } from '@gouda/plugin-workflows/client/api.ts'
import { StartDialog } from '@gouda/plugin-workflows/client/StartDialog.tsx'
import { ContextMenu, type ContextMenuItem } from '@gouda/ui/kit.tsx'
import type { App } from '../state/app.tsx'
import { keepWorkflowRun } from './Workflows.tsx'

/** What a workflow runs on from a menu: one of a project's pull requests, or an issue. */
export type RunTarget = { for: 'pr'; projectId: string; number: number } | { for: 'issue'; projectId: string; item: SourceItemKey }

const NOUN: Record<WorkflowInputFor, string> = { pr: 'pull requests', issue: 'issues' }

type Starting = { worktree: Worktree; workflow: LoadedWorkflow; fixed: Record<string, WorkflowValue>; on: string }

/** The live worktree a target's run goes in: the one with the pull request, or started from the issue, else the project folder. */
function worktreeFor(app: App, target: RunTarget): Worktree | undefined {
  const live = app.data.worktrees.filter((w) => w.projectId === target.projectId && w.archivedAt == null)
  const own = target.for === 'pr'
    ? live.find((w) => app.data.prs[w.id]?.number === target.number)
    : live.find((w) => w.origin?.kind === 'issue' && w.origin.provider === target.item.provider && w.origin.identifier === target.item.identifier)
  return own ?? live.find((w) => w.isPrimary)
}

/** The workflow's input that takes the target, filled with its number or identifier. */
function valuesFor(workflow: LoadedWorkflow, target: RunTarget): Record<string, WorkflowValue> {
  const input = workflow.inputs?.find((each) => each.for === target.for)
  if (!input) return {}
  if (target.for === 'issue') return { [input.name]: target.item.identifier }
  return { [input.name]: input.schema?.type === 'number' ? target.number : String(target.number) }
}

/** The other inputs' defaults, or null when one of them needs a value only a person can give. */
function defaultsBeside(workflow: LoadedWorkflow, fixed: Record<string, WorkflowValue>): Record<string, WorkflowValue> | null {
  const rest = (workflow.inputs ?? []).filter((input) => !Object.hasOwn(fixed, input.name))
  if (rest.some((input) => input.required && input.default == null)) return null
  return Object.fromEntries(rest.flatMap((input) => (input.default == null ? [] : [[input.name, input.default]])))
}

const targetName = (target: RunTarget) => (target.for === 'pr' ? `#${target.number}` : target.item.identifier)

/**
 * The menu a right-click on a pull request or an issue opens: the workflows with an input for it. What was clicked
 * fills that input, so a workflow that needs nothing else runs straight away, and one that does asks only for the rest.
 * A run starts in the background, leaving you on the list to start more. `open` shows the menu at the click, and `view`
 * draws it and the dialog.
 */
export function createWorkflowMenu(app: App) {
  const [menu, setMenu] = createSignal<{ x: number; y: number; items: ContextMenuItem[] } | null>(null)
  const [starting, setStarting] = createSignal<Starting | null>(null)

  const open = async (target: RunTarget, event: MouseEvent) => {
    event.preventDefault()
    const at = { x: event.clientX, y: event.clientY }
    const worktree = worktreeFor(app, target)
    if (!worktree) return
    let workflows: LoadedWorkflow[]
    try {
      workflows = (await app.api.get<WorkflowListing>(`/v1/worktrees/${encodeURIComponent(worktree.id)}/workflows`)).workflows
    } catch (error) {
      return app.fail(error)
    }
    const offered = workflows.filter((workflow) => workflow.inputs?.some((input) => input.for === target.for))
    const item = (workflow: LoadedWorkflow): ContextMenuItem => {
      const fixed = valuesFor(workflow, target)
      const defaults = defaultsBeside(workflow, fixed)
      if (!defaults) return { label: `Run ${workflow.name}…`, icon: 'workflows', onSelect: () => setStarting({ worktree, workflow, fixed, on: targetName(target) }) }
      return { label: `Run ${workflow.name}`, icon: 'workflows', onSelect: () => void start(worktree, workflow, { ...defaults, ...fixed }, targetName(target)).catch(app.fail) }
    }
    const items: ContextMenuItem[] = offered.length
      ? offered.map(item)
      : [{ label: `No workflows run on ${NOUN[target.for]}`, disabled: true, title: `Set for = "${target.for}" on a workflow's input to run it from here.`, onSelect: () => {} }]
    setMenu({ ...at, items })
  }

  const start = async (worktree: Worktree, workflow: LoadedWorkflow, inputs: Record<string, WorkflowValue>, on: string) => {
    const run = await startRun(app.api, worktree.id, workflow, inputs)
    keepWorkflowRun(app, worktree.id, run.id)
    app.notify('info', `Started ${workflow.name} on ${on} in ${worktree.name}.`)
  }

  const view = () => (
    <>
      <Show when={menu()}>{(m) => <ContextMenu x={m().x} y={m().y} items={m().items} onClose={() => setMenu(null)} />}</Show>
      <Show when={starting()} keyed>
        {(pick) => (
          <StartDialog
            workflow={pick.workflow}
            fixed={pick.fixed}
            on={pick.on}
            where={pick.worktree.name}
            start={(inputs) => start(pick.worktree, pick.workflow, inputs, pick.on)}
            onClose={() => setStarting(null)}
          />
        )}
      </Show>
    </>
  )

  return { open, view }
}
