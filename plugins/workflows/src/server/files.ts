import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Git } from '@gouda/server/git.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { refId, type LoadedWorkflow, type WorkflowFileError, type WorkflowLayer, type WorkflowListing } from '../contract.ts'
import { validateWorkflow, type WorkflowValidationCatalog } from './definition.ts'
import { parseWorkflowToml } from '../toml.ts'
import { checkWorkflowTrees } from './tree.ts'

/** Where a layer keeps its files, under the worktree's checkout or the home folder. */
export const workflowsDir = (base: string): string => join(base, '.gouda', 'workflows')

/** A layer's workflow files, each by its name without `.toml`, read when it's looked at. */
type LayerFiles = Array<{ file: string; read(): string }>

function folderFiles(base: string | null): LayerFiles {
  if (!base) return []
  let entries: string[]
  try {
    entries = readdirSync(workflowsDir(base)).filter((entry) => entry.endsWith('.toml')).sort()
  } catch {
    return []
  }
  return entries.map((entry) => ({ file: entry.slice(0, -'.toml'.length), read: () => readFileSync(join(workflowsDir(base), entry), 'utf8') }))
}

function scan(files: LayerFiles, layer: WorkflowLayer, catalog: WorkflowValidationCatalog): WorkflowListing {
  const listing: WorkflowListing = { workflows: [], errors: [] }
  for (const { file, read } of files) {
    const id = refId({ layer, file })
    const fail = (message: string) => listing.errors.push({ id, layer, file, message })
    let def
    try {
      def = parseWorkflowToml(read(), file)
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

/** A repo file wins over a personal one with the same file name, even when the repo's copy can't be read. */
function layered(repo: WorkflowListing, user: WorkflowListing): WorkflowListing {
  const taken = new Set([...repo.workflows, ...repo.errors].map((workflow) => workflow.file))
  const workflows: LoadedWorkflow[] = [...repo.workflows, ...user.workflows.filter((workflow) => !taken.has(workflow.file))]
  const errors: WorkflowFileError[] = [...repo.errors, ...user.errors]
  return { workflows, errors }
}

/**
 * Every workflow file a worktree sees, each checked on its own: its checkout's `.gouda/workflows/*.toml`,
 * then the home folder's. A repo file wins over a personal one with the same file name, even when the
 * repo's copy can't be read. Every file that can't be read is an error row, shadowed or not.
 */
export function readWorkflowFiles(repoDir: string | null, userDir: string | null, catalog: WorkflowValidationCatalog): WorkflowListing {
  return layered(scan(folderFiles(repoDir), 'repo', catalog), scan(folderFiles(userDir), 'user', catalog))
}

/** The workflows a worktree can run: `readWorkflowFiles`, with every workflow whose tree of child workflows doesn't check out moved to the errors. */
export function loadWorkflowFiles(repoDir: string | null, userDir: string | null, catalog: WorkflowValidationCatalog): WorkflowListing {
  return checkWorkflowTrees(readWorkflowFiles(repoDir, userDir, catalog))
}

/**
 * The workflows a commit of the repo holds, as `loadWorkflowFiles` reads them, with the home folder's
 * personal ones. The repo's files are read from `ref`'s tree, not from any checkout.
 */
export async function loadCommittedWorkflows(git: Pick<Git, 'run' | 'tryRun'>, repoPath: string, ref: string, userDir: string | null, catalog: WorkflowValidationCatalog): Promise<WorkflowListing> {
  const tree = await git.tryRun(repoPath, ['ls-tree', '-z', `${ref}:.gouda/workflows`])
  const blobs = (tree ?? '').split('\0').flatMap((line) => {
    const match = /^\d+ blob ([0-9a-f]+)\t(.+\.toml)$/.exec(line)
    return match ? [{ sha: match[1]!, entry: match[2]! }] : []
  }).sort((a, b) => (a.entry < b.entry ? -1 : 1))
  const files: LayerFiles = await Promise.all(blobs.map(async ({ sha, entry }) => {
    const text = await git.run(repoPath, ['cat-file', 'blob', sha]).catch((error: unknown) => error as Error)
    return {
      file: entry.slice(0, -'.toml'.length),
      read: () => {
        if (text instanceof Error) throw text
        return text
      },
    }
  }))
  return checkWorkflowTrees(layered(scan(files, 'repo', catalog), scan(folderFiles(userDir), 'user', catalog)))
}
