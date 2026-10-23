// Claude's tools for a worktree on a `gh stack`: what each branch holds, committing to a lower one, and pushing them all.
import { z } from 'zod'
import { agentTool, ToolError, type AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { PrStack, PullDetail, StackDone, StackMeasureRun } from '../contract.ts'
import { count } from './checks.ts'
import { measureSummary } from './stack-measure.ts'
import type { Layer } from './stack-ops.ts'
import { plain } from './writes.ts'

const DESCRIPTION_CHARS = 400
const MAX_FILES = 40
const MAX_SUBJECTS = 12

export type StackAccess = {
  /** The worktree and the stack its branch is an open member of. Throws `not_stacked` when it's on none. */
  place(worktreeId: string): { worktree: Worktree; stack: PrStack }
  layers(worktree: Worktree, stack: PrStack): Promise<Map<string, Layer>>
  /** A member's pull request as Gouda last read it, or null when it can't be read. */
  pull(worktree: Worktree, number: number): Promise<PullDetail | null>
  commit(worktreeId: string, request: Record<string, unknown>, options: { fromWorktree: boolean }): Promise<StackDone>
  push(worktreeId: string): Promise<StackDone>
  /** Measures the stack with the project's measure command, joining a run under way, and answers once it's done. */
  measure(worktreeId: string, samples?: number): Promise<StackMeasureRun>
}

/** Runs a stack action, telling Claude in a sentence when it's refused. */
async function acting<T>(act: () => Promise<T> | T): Promise<T> {
  try {
    return await act()
  } catch (error) {
    if (error instanceof HttpError) throw new ToolError(error.code === 'not_stacked' ? "This worktree's branch isn't on a gh stack." : error.message)
    throw error
  }
}

const capped = (items: string[], max: number, joiner: string) => `${items.slice(0, max).join(joiner)}${items.length > max ? `${joiner}+${items.length - max} more` : ''}`

function memberLines(member: PrStack['members'][number], place: number, own: boolean, layer: Layer | undefined, pull: PullDetail | null | undefined): string[] {
  const here = own ? ' (this worktree)' : ''
  const title = pull?.pull?.title ? ` ${pull.pull.title}` : ''
  const head = `${place}. ${member.branch}${here}, ${member.pr == null ? 'no pull request yet' : `#${member.pr}${title}`}`
  if (member.merged) return [`${head}: merged`]
  const detail = pull?.pull
  const open = pull ? pull.threads.filter((thread) => !thread.resolved).length : 0
  const state = detail ? [detail.draft && detail.state === 'open' ? 'draft' : detail.state, ...(open ? [count(open, 'open review thread')] : [])].join(', ') : ''
  const description = plain(detail?.body ?? '').trim().replace(/\s+/g, ' ')
  return [
    state ? `${head}: ${state}` : head,
    ...(description ? [`   Description: ${description.length > DESCRIPTION_CHARS ? `${description.slice(0, DESCRIPTION_CHARS)}…` : description}`] : []),
    ...(layer?.subjects.length ? [`   Commits: ${capped(layer.subjects, MAX_SUBJECTS, '; ')}`] : []),
    ...(layer ? [`   Files (${layer.files.length}): ${layer.files.length ? capped(layer.files, MAX_FILES, ', ') : 'none'}`] : []),
  ]
}

/** The stack as Claude reads it: each branch bottom first, with its pull request and what it adds on the one below. */
export function stackOverview(worktree: Worktree, stack: PrStack, layers: Map<string, Layer>, pulls: Map<number, PullDetail | null>): string {
  const open = stack.members.filter((member) => !member.merged).length
  return [
    `${worktree.branch} is on a gh stack of ${open} open branch${open === 1 ? '' : 'es'} into ${stack.trunk}. Each branch builds on the one below it and holds what its own pull request is about. Bottom first:`,
    '',
    ...stack.members.flatMap((member, i) => memberLines(member, i + 1, member.branch === worktree.branch, layers.get(member.branch), member.pr == null ? undefined : pulls.get(member.pr))),
    '',
    'To put a change on a lower branch, make it in this worktree, then commit it there with stack_commit, naming its files when others belong elsewhere. The branches above it are restacked, so this worktree has the change too. The pr_ tools take a lower pull request\'s number to read or answer its reviews. Push the stack with stack_push rather than gh stack, which can\'t find the stack from a linked worktree.',
  ].join('\n')
}

/** The member `name` means: a branch on the stack, or a pull request number on it, with or without its #. */
function memberBranch(stack: PrStack, name: string): string {
  const number = /^#?(\d+)$/.exec(name.trim())?.[1]
  return (number ? stack.members.find((member) => member.pr === Number(number))?.branch : undefined) ?? name.trim()
}

const said = (done: StackDone) => [done.message, done.warning].filter(Boolean).join(' ')

export const stackTools = (stacks: () => StackAccess): AgentTool[] => [
  agentTool({
    name: 'stack_overview',
    description: "The gh stack the current worktree's branch is on: each branch bottom first, with its pull request's title, state, description and open review threads, and the commits and files it adds on the branch below. Read it before working in a stacked worktree, to decide which branch a change belongs on.",
    input: z.object({}),
    risk: 'read',
    row: () => ({ verb: 'read', subject: 'the stack' }),
    handler: async (_input, { worktreeId }) => {
      const access = stacks()
      const { worktree, stack } = await acting(() => access.place(worktreeId))
      const numbers = stack.members.flatMap((member) => (member.pr == null || member.merged ? [] : [member.pr]))
      const [layers, read] = await Promise.all([
        access.layers(worktree, stack),
        Promise.all(numbers.map(async (number) => [number, await access.pull(worktree, number)] as const)),
      ])
      return stackOverview(worktree, stack, layers, new Map(read))
    },
  }),
  agentTool({
    name: 'stack_commit',
    description: "Commits changes in the current worktree to a lower branch of its gh stack, then restacks the branches above it, so the change lands on that branch and every one above, this worktree's included. Give paths to commit just those files; otherwise it commits what's staged, or everything when nothing is. The change has to apply to that branch as it is. Commit hooks don't run. For the worktree's own branch, commit with git as usual.",
    input: z.object({
      branch: z.string().trim().min(1).describe("The branch to commit to, as stack_overview names it, or its pull request's number."),
      message: z.string().trim().min(1).describe('The commit message.'),
      paths: z.array(z.string().min(1)).optional().describe('The files to commit, relative to the repository root, new and deleted ones included.'),
    }),
    risk: 'write',
    row: ({ branch }) => ({ verb: 'committed', action: 'commit', subject: `to ${branch}` }),
    handler: async ({ branch, message, paths }, { worktreeId }) => {
      const access = stacks()
      const { stack } = await acting(() => access.place(worktreeId))
      return said(await acting(() => access.commit(worktreeId, { member: memberBranch(stack, branch), message, paths }, { fromWorktree: true })))
    },
  }),
  agentTool({
    name: 'stack_push',
    description: "Pushes each open branch of the current worktree's gh stack to its push remote, so their pull requests show what's committed. Each branch is pushed with a lease, so one that moved on the remote is left alone. The user is asked first.",
    input: z.object({}),
    risk: 'write',
    approval: 'ask',
    asked: (_input, { worktreeId }) => {
      try {
        const { stack } = stacks().place(worktreeId)
        return { branches: stack.members.filter((member) => !member.merged).map((member) => member.branch).join(', ') }
      } catch {
        return {}
      }
    },
    row: () => ({ verb: 'pushed', action: 'push', subject: 'the stack' }),
    handler: async (_input, { worktreeId }) => said(await acting(() => stacks().push(worktreeId))),
  }),
  agentTool({
    name: 'stack_measure',
    description: "Runs the project's measure command on each open branch of the current worktree's gh stack, such as a request's time against each branch's review app, and gives each branch's median bottom first with how it moved from the branch below. The biggest move points at the branch that brought the cost in; read that branch's changes in stack_overview next. Takes a while: a warm-up, then several samples of each branch.",
    input: z.object({ samples: z.number().int().min(1).max(20).optional().describe("Samples of each branch (default: the project's setting).") }),
    risk: 'write',
    row: () => ({ verb: 'measured', subject: 'the stack' }),
    handler: async ({ samples }, { worktreeId }) => measureSummary(await acting(() => stacks().measure(worktreeId, samples))),
  }),
]
