import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { messageOf } from '@gouda/ui/errors.ts'
import { refId, type LoadedWorkflow, type WorkflowFileError, type WorkflowLayer, type WorkflowListing } from '../contract.ts'
import { validateWorkflow, type WorkflowValidationCatalog } from './definition.ts'
import { parseWorkflowToml } from '../toml.ts'
import { checkWorkflowTrees } from './tree.ts'

/** Where a layer keeps its files, under the worktree's checkout or the home folder. */
export const workflowsDir = (base: string): string => join(base, '.gouda', 'workflows')

function scan(base: string | null, layer: WorkflowLayer, catalog: WorkflowValidationCatalog): WorkflowListing {
  const listing: WorkflowListing = { workflows: [], errors: [] }
  if (!base) return listing
  let entries: string[]
  try {
    entries = readdirSync(workflowsDir(base)).filter((entry) => entry.endsWith('.toml')).sort()
  } catch {
    return listing
  }
  for (const entry of entries) {
    const file = entry.slice(0, -'.toml'.length)
    const id = refId({ layer, file })
    const fail = (message: string) => listing.errors.push({ id, layer, file, message })
    let def
    try {
      def = parseWorkflowToml(readFileSync(join(workflowsDir(base), entry), 'utf8'), file)
    } catch (error) {
      fail(messageOf(error, 'unreadable workflow file'))
      continue
    }
    const problems = validateWorkflow(def, catalog)
    if (problems.length) fail(problems.join('\n'))
    else listing.workflows.push({ ...def, id, layer, file })
  }
  return listing
}

/**
 * Every workflow file a worktree sees, each checked on its own: its checkout's `.gouda/workflows/*.toml`,
 * then the home folder's. A repo file wins over a personal one with the same file name, even when the
 * repo's copy can't be read. Every file that can't be read is an error row, shadowed or not.
 */
export function readWorkflowFiles(repoDir: string | null, userDir: string | null, catalog: WorkflowValidationCatalog): WorkflowListing {
  const repo = scan(repoDir, 'repo', catalog)
  const user = scan(userDir, 'user', catalog)
  const taken = new Set([...repo.workflows, ...repo.errors].map((workflow) => workflow.file))
  const workflows: LoadedWorkflow[] = [...repo.workflows, ...user.workflows.filter((workflow) => !taken.has(workflow.file))]
  const errors: WorkflowFileError[] = [...repo.errors, ...user.errors]
  return { workflows, errors }
}

/** The workflows a worktree can run: `readWorkflowFiles`, with every workflow whose tree of child workflows doesn't check out moved to the errors. */
export function loadWorkflowFiles(repoDir: string | null, userDir: string | null, catalog: WorkflowValidationCatalog): WorkflowListing {
  return checkWorkflowTrees(readWorkflowFiles(repoDir, userDir, catalog))
}
