import { z } from 'zod'
import { agentTool, ToolError, type AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { Comment, PullDetail, PullFile, PullFiles, Review, Thread } from '../contract.ts'
import { checksReport, count } from './checks.ts'
import { plainText } from './context.ts'
import type { WorktreePull } from './pulls.ts'

/** The worktree's pull request, read fresh from GitHub (the mirror answers when it can't be reached), or null when it has none. */
export type PullAccess = {
  pullDetail(worktreeId: string): Promise<WorktreePull<PullDetail> | null>
  /** The files it changes, with their patches. */
  pullFiles(worktreeId: string): Promise<WorktreePull<PullFiles> | null>
}

const NO_PULL = 'No pull request is linked to this worktree.'

const FAILURES: Record<string, string> = {
  reauth: "GitHub turned down Gouda's sign-in. Ask the user to reconnect GitHub.",
  rate_limited: 'GitHub is limiting requests. Try again in a minute.',
  forbidden: "Gouda's GitHub account can't read this repository.",
  sso: "GitHub needs Gouda's token authorised for the organisation's single sign-on.",
  github_unavailable: "GitHub couldn't be reached. Try again shortly.",
  pull_not_found: "GitHub can't find this worktree's pull request.",
}

/** Reads the worktree's pull request, telling Claude in a sentence when GitHub can't. */
async function reading<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof HttpError) throw new ToolError(FAILURES[error.code] ?? error.message)
    throw error
  }
}

const words = (code: string) => code.toLowerCase().replaceAll('_', ' ')
const indent = (text: string, by: string) => text.split('\n').map((line, i) => (i === 0 || !line ? line : `${by}${line}`)).join('\n')
const said = (html: string | null) => (html ? plainText(html) : '')

function overview({ number, url, pull }: WorktreePull<PullDetail>): string {
  if (!pull) return `Pull request #${number}\n${url}`
  const body = said(pull.body)
  return [
    `Pull request #${number}: ${pull.title}`,
    url,
    `State: ${pull.state}${pull.draft ? ', draft' : ''}`,
    `Branch: ${pull.headRef ?? '?'} into ${pull.baseRef ?? '?'}`,
    ...(pull.author ? [`Author: ${pull.author}`] : []),
    ...(pull.reviewDecision ? [`Review decision: ${words(pull.reviewDecision)}`] : []),
    '',
    body || 'No description.',
  ].join('\n')
}

const reviewLine = ({ author, state, body }: Review) => {
  const text = said(body)
  return `- ${author ?? 'ghost'}, ${words(state ?? 'commented')}${text ? `: ${indent(text, '  ')}` : ''}`
}

const threadLines = ({ path, line, comments }: Thread) =>
  [`- ${path ?? 'the pull request'}${line != null ? `:${line}` : ''}`, ...comments.map((c) => `  ${c.author ?? 'ghost'}: ${indent(said(c.body), '    ')}`)].join('\n')

const commentLine = ({ author, body }: Comment) => `- ${author ?? 'ghost'}: ${indent(said(body), '  ')}`

function reviewComments({ number, reviews, threads, comments }: WorktreePull<PullDetail>, includeResolved: boolean): string {
  // A review that only carries inline comments has no body of its own; its comments are in the threads.
  const spoken = reviews.filter((review) => review.state !== 'COMMENTED' || said(review.body))
  const open = threads.filter((thread) => !thread.resolved)
  const resolved = threads.filter((thread) => thread.resolved)
  if (!spoken.length && !threads.length && !comments.length) return `Pull request #${number} has no reviews or comments yet.`
  const leftOut = !includeResolved && resolved.length
    ? `${count(resolved.length, 'resolved thread')} ${resolved.length === 1 ? 'is' : 'are'} left out; ask with includeResolved to see ${resolved.length === 1 ? 'it' : 'them'}.`
    : ''
  const sections = [
    spoken.length ? `Reviews:\n${spoken.map(reviewLine).join('\n')}` : '',
    [open.length ? `Open threads:\n${open.map(threadLines).join('\n')}` : '', leftOut].filter(Boolean).join('\n'),
    includeResolved && resolved.length ? `Resolved threads:\n${resolved.map(threadLines).join('\n')}` : '',
    comments.length ? `Conversation:\n${comments.map(commentLine).join('\n')}` : '',
  ]
  return [`Review comments on pull request #${number}.`, ...sections.filter(Boolean)].join('\n\n')
}

const changes = (file: PullFile) => `${file.status ?? 'changed'}, +${file.additions ?? 0} -${file.deletions ?? 0}`

function changedFiles({ number, files, completeness }: WorktreePull<PullFiles>): string {
  const added = files.reduce((sum, file) => sum + (file.additions ?? 0), 0)
  const deleted = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0)
  return [
    `Pull request #${number} changes ${count(files.length, 'file')} (+${added} -${deleted}):`,
    ...files.map((file) => `- ${file.path}: ${changes(file)}`),
    ...(completeness.kind === 'incomplete' ? [`GitHub lists only the first ${completeness.received} of ${completeness.reportedTotal ?? 'more'} files.`] : []),
  ].join('\n')
}

function filePatch({ number, files }: WorktreePull<PullFiles>, path: string): string {
  const file = files.find((f) => f.path === path)
  if (!file) throw new ToolError(`Pull request #${number} doesn't change ${path}.`)
  return `${path}: ${changes(file)}\n\n${file.patch ?? 'GitHub has no patch for this file. It may be binary or too large.'}`
}

export const pullRequestTools = (github: PullAccess): AgentTool[] => [
  agentTool({
    name: 'pr_overview',
    description: "The current worktree's pull request: title, number, state, draft, base and head branches, body, review decision and URL.",
    input: z.object({}),
    risk: 'read',
    row: () => ({ verb: 'read', subject: 'pull request' }),
    handler: async (_input, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail(worktreeId))
      return pull ? overview(pull) : NO_PULL
    },
  }),
  agentTool({
    name: 'pr_checks',
    description: "The CI checks on the current worktree's pull request, read fresh from GitHub, with the failing ones called out and pending ones marked. A pull request with no checks is not the same as a green one.",
    input: z.object({}),
    risk: 'read',
    row: () => ({ verb: 'checked', subject: 'PR checks' }),
    handler: async (_input, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail(worktreeId))
      return pull ? checksReport(pull.number, pull.checks, pull.pull?.headSha ?? null) : NO_PULL
    },
  }),
  agentTool({
    name: 'pr_review_comments',
    description: "What reviewers said about the current worktree's pull request: submitted reviews, inline comment threads with file and line, and conversation comments. Open threads only unless you ask for resolved ones.",
    input: z.object({ includeResolved: z.boolean().optional().describe('Include threads a reviewer has marked resolved (default: false).') }),
    risk: 'read',
    row: () => ({ verb: 'read', subject: 'review comments' }),
    handler: async ({ includeResolved = false }, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail(worktreeId))
      return pull ? reviewComments(pull, includeResolved) : NO_PULL
    },
  }),
  agentTool({
    name: 'pr_changed_files',
    description: "The files the current worktree's pull request changes, with additions and deletions. Give a path for that file's patch.",
    input: z.object({ path: z.string().min(1).optional().describe("A changed file's path, relative to the repository root, for its patch.") }),
    risk: 'read',
    row: ({ path }) => ({ verb: 'read', subject: path ? `PR diff of ${path}` : 'changed files' }),
    handler: async ({ path }, { worktreeId }) => {
      const pull = await reading(() => github.pullFiles(worktreeId))
      if (!pull) return NO_PULL
      return path ? filePatch(pull, path) : changedFiles(pull)
    },
  }),
]
