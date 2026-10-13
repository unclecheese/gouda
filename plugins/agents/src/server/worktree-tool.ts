import { z } from 'zod'
import { branchFromName } from '@gouda/core/command/branch-name.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import { agentTool, ToolError, type AgentTool } from './tools.ts'

/** What the tool needs from the service, once the agents plugin has started. */
export type WorktreeToolDeps = Pick<ServiceContext, 'worktrees' | 'projects' | 'worktreeOps'> & {
  /** Opens a Claude session in the worktree, sends it the prompt and returns the session's id. */
  startSession(worktreeId: string, prompt: string): string
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException('The call was stopped.', 'AbortError'))
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

const ready = (deps: WorktreeToolDeps | null): WorktreeToolDeps => {
  if (!deps) throw new ToolError('Worktrees are not available yet.')
  return deps
}

/** Claude's tool for making another worktree in its own worktree's project. `deps` is null until the agents plugin inits. */
export const worktreeTool = (deps: () => WorktreeToolDeps | null): AgentTool =>
  agentTool({
    name: 'worktree_create',
    description:
      "Makes a new worktree in the current worktree's project, as Gouda's New worktree dialog does, and waits until it's ready, setup command and all. " +
      "It shows in Gouda's sidebar straight away. Give a name to cut a new branch named from it, or `existing` with a branch that has no worktree yet to check that out. " +
      'With `prompt`, it then opens a Claude session in the new worktree and sends it the prompt, and the user is asked first. ' +
      "That session sees nothing of this conversation, so make the prompt a complete handoff, and leave the work to it. A new branch starts from `base`, so uncommitted changes here aren't in it.",
    input: z
      .object({
        name: z.string().trim().min(1).optional().describe("The worktree's name in Gouda (default with `existing`: the branch)."),
        branch: z.string().trim().min(1).optional().describe('The branch: the new one to make (default: one made from the name), or with `existing`, the one to check out.'),
        base: z.string().trim().min(1).optional().describe("The branch to cut a new branch from (default: the project's default branch)."),
        existing: z.boolean().optional().describe('Check out `branch`, which already exists, instead of making a new branch (default: false).'),
        prompt: z.string().trim().min(1).optional().describe("The first message for a Claude session in the new worktree, in Markdown. Without it, no session starts."),
      })
      .refine((input) => (input.existing ? input.branch : input.name), 'Give a name for a new branch, or `existing` with a branch.'),
    risk: 'write',
    approval: 'ask',
    asks: ({ prompt }) => prompt != null,
    asked: ({ name, branch, base, existing, prompt }, { worktreeId }) => {
      if (existing) return { name: name ?? branch, branch, body: prompt }
      const { worktrees, projects } = ready(deps())
      const project = projects.get(worktrees.get(worktreeId).projectId)
      return { name, branch: branch ?? branchFromName(name!), base: base ?? project.defaultBranch, body: prompt }
    },
    row: ({ name, branch, prompt }) => ({ verb: 'created', action: 'create', subject: `worktree ${name ?? branch}${prompt ? ' with a Claude session' : ''}` }),
    handler: async ({ name, branch, base, existing, prompt }, { worktreeId, signal }) => {
      const { worktrees, worktreeOps, startSession } = ready(deps())
      const { projectId } = worktrees.get(worktreeId)
      const made = await worktreeOps.create(projectId, existing ? { kind: 'branch', name, branch } : { name, branch, base })
      const provisioned = await abortable(worktreeOps.provisioned(made.id), signal)
      if (provisioned.status === 'failed') throw new ToolError(`Couldn't make the worktree: ${provisioned.error}`)
      const { id, name: madeName, branch: madeBranch, path } = provisioned.worktree
      return { id, name: madeName, branch: madeBranch, path, ...(prompt ? { sessionId: startSession(id, prompt) } : {}) }
    },
  })
