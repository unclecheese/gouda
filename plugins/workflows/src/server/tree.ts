// The tree of workflows a run can start: each `workflow` step's child, and theirs, resolved against
// the worktree's catalogue, checked, and frozen into the root run so editing a file mid-run changes nothing.
import type { LoadedWorkflow, WorkflowListing, WorkflowStepDef } from '../contract.ts'
import type { WorkflowGraph } from './store.ts'

/** How many levels of child workflows a root may start below itself. */
export const MAX_CHILD_DEPTH = 3

/** How many child runs a root's tree starts unless its `max_children` says otherwise, and the most it may say. */
export const DEFAULT_MAX_CHILDREN = 50
export const MAX_CHILDREN = 200

/** Kinds whose steps start another workflow, named in their `workflow` field. */
export const CHILD_KINDS: ReadonlySet<string> = new Set(['workflow', 'for-each'])

/** The workflow a step names: by id, or by file name, which the catalogue already resolved repo first. */
export const findWorkflow = (workflows: Iterable<LoadedWorkflow>, ref: string): LoadedWorkflow | undefined => {
  const all = [...workflows]
  return all.find((workflow) => workflow.id === ref) ?? all.find((workflow) => workflow.file === ref)
}

const childSteps = (workflow: LoadedWorkflow): WorkflowStepDef[] =>
  workflow.steps.filter((step) => CHILD_KINDS.has(step.kind) && typeof step.workflow === 'string')

/** What is wrong with the inputs a step gives its child: one the child doesn't declare, or a required one it leaves out. */
function inputProblems(label: string, step: WorkflowStepDef, child: LoadedWorkflow): string[] {
  const given = Object.keys(step.with ?? {})
  const declared = child.inputs ?? []
  return [
    ...given.filter((name) => !declared.some((input) => input.name === name))
      .map((name) => `${label} gives '${child.name}' input '${name}', which it doesn't declare`),
    ...declared.filter((input) => input.required && input.default == null && !given.includes(input.name))
      .map((input) => `${label} doesn't give '${child.name}' its required input '${input.name}'`),
  ]
}

/**
 * Every workflow `root` can start, walked from its steps down, and what is wrong with the walk: a
 * child that isn't in the catalogue or can't be read, inputs the child doesn't take, a cycle, or a
 * tree deeper than MAX_CHILD_DEPTH. A problem below the root names the workflow it sits in.
 */
export function workflowTree(root: LoadedWorkflow, listing: WorkflowListing): { graph: WorkflowGraph; problems: string[] } {
  const graph: WorkflowGraph = {}
  const problems = new Set<string>()
  const walk = (workflow: LoadedWorkflow, path: LoadedWorkflow[]) => {
    for (const step of childSteps(workflow)) {
      const label = path.length ? `workflow '${workflow.name}' step '${step.name}'` : `step '${step.name}'`
      const ref = step.workflow!
      const child = findWorkflow(listing.workflows, ref)
      if (!child) {
        const unreadable = listing.errors.some((error) => error.id === ref || error.file === ref)
        problems.add(unreadable ? `${label} runs workflow '${ref}', which can't be read` : `${label} runs unknown workflow '${ref}'`)
        continue
      }
      for (const problem of inputProblems(label, step, child)) problems.add(problem)
      const trail = [...path, workflow, child]
      const names = trail.map((node) => node.name).join(' → ')
      if ([...path, workflow].some((node) => node.id === child.id)) {
        problems.add(`workflows can't run each other in a cycle: ${names}`)
        continue
      }
      if (trail.length - 1 > MAX_CHILD_DEPTH) {
        problems.add(`workflow '${root.name}' nests child workflows more than ${MAX_CHILD_DEPTH} deep: ${names}`)
        continue
      }
      graph[child.id] = child
      walk(child, [...path, workflow])
    }
  }
  walk(root, [])
  return { graph, problems: [...problems] }
}

/** The listing with every workflow whose tree doesn't check out moved to its errors. */
export function checkWorkflowTrees(listing: WorkflowListing): WorkflowListing {
  const workflows: LoadedWorkflow[] = []
  const errors = [...listing.errors]
  for (const workflow of listing.workflows) {
    const { problems } = workflowTree(workflow, listing)
    if (!problems.length) workflows.push(workflow)
    else errors.push({ id: workflow.id, layer: workflow.layer, file: workflow.file, message: problems.join('\n') })
  }
  return { workflows, errors }
}
