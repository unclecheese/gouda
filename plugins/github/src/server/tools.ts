import { z } from 'zod'
import { agentTool, ToolError, type AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import type { PullRequest } from '@gouda/protocol/domain.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { Comment, CreatePullInput, PullDetail, PullFile, PullFiles, Review, Thread } from '../contract.ts'
import { checksReport, count } from './checks.ts'
import { plainText } from './context.ts'
import type { WorktreePull } from './pulls.ts'
import type { PullWrites } from './writes.ts'

type Place = { path: string | null; line: number | null }

/** The worktree's pull request, read fresh from GitHub (the mirror answers when it can't be reached), or null when it has none. */
export type PullAccess = {
  pullDetail(worktreeId: string): Promise<WorktreePull<PullDetail> | null>
  /** The worktree's pull request as Gouda last read it, asking GitHub only when it never has. */
  lastRead(worktreeId: string): Promise<WorktreePull<PullDetail> | null>
  /** The files it changes, with their patches. */
  pullFiles(worktreeId: string): Promise<WorktreePull<PullFiles> | null>
  /** What Gouda posts to pull requests as the user. */
  writes(): PullWrites
  /** Opens a pull request from the worktree's branch, pushing it first when it needs to, and links it. */
  createPull(worktreeId: string, input: CreatePullInput): Promise<PullRequest>
  /** The branch a pull request from the worktree goes into unless another is named. */
  defaultBase(worktreeId: string): string
  /** The worktree's branch as last read, and whether origin is missing any of it, so it would be pushed first. */
  head(worktreeId: string): { branch: string | null; needsPush: boolean }
  /** Where a review thread sits, for its row, or null before Gouda has read it. */
  threadPlace(threadId: string): Place | null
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

const TEXT_FIELD_WORDS: Record<string, string> = { title: 'title', body: 'description' }

const WRITE_FAILURES: Record<string, string> = { ...FAILURES, forbidden: "Gouda's GitHub account can't post to this repository." }

/** Asks GitHub, telling Claude in a sentence when it can't. */
const asking = (failures: Record<string, string>) => async <T>(ask: () => Promise<T>): Promise<T> => {
  try {
    return await ask()
  } catch (error) {
    if (error instanceof HttpError) throw new ToolError(failures[error.code] ?? error.message)
    throw error
  }
}
const reading = asking(FAILURES)
const writing = asking(WRITE_FAILURES)

const words = (code: string) => code.toLowerCase().replaceAll('_', ' ')
const indent = (text: string, by: string) => text.split('\n').map((line, i) => (i === 0 || !line ? line : `${by}${line}`)).join('\n')
const said = (html: string | null) => (html ? plainText(html) : '')

function overview({ number, url, pull }: WorktreePull<PullDetail>): string {
  if (!pull) return `Pull request #${number}\n${url}`
  const body = (pull.body ?? '').replaceAll('\r\n', '\n').trim()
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

const at = ({ path, line }: Place) => `${path ?? 'the pull request'}${line != null ? `:${line}` : ''}`

const threadLines = (thread: Thread) =>
  [`- ${at(thread)} (thread ${thread.threadId})`, ...thread.comments.map((c) => `  ${c.author ?? 'ghost'} (comment ${c.id}): ${indent(said(c.body), '    ')}`)].join('\n')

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

function threadOf({ number, threads }: WorktreePull<PullDetail>, threadId: string): Thread {
  const thread = threads.find((t) => t.threadId === threadId)
  if (!thread) throw new ToolError(`Pull request #${number} has no review thread ${threadId}. pr_review_comments lists its threads' ids.`)
  return thread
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

/** What github_pull_create tells Claude it opened. */
type Opened = Pick<PullRequest, 'number' | 'url' | 'title' | 'state'>

/** The number of the pull request github_pull_create opened, from what it told Claude. */
function openedNumber(output: string | undefined): number | null {
  try {
    const opened = JSON.parse(output ?? '') as Partial<Opened>
    return typeof opened.number === 'number' ? opened.number : null
  } catch {
    return null
  }
}

/** The fields an edit found changed on GitHub, from its `pull_edited` refusal, as words. */
const editedWords = (error: HttpError) => {
  const fields = Object.keys((error.details.current ?? {}) as object).map((field) => TEXT_FIELD_WORDS[field] ?? field)
  return fields.join(' and ') || 'title or description'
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
    description: "What reviewers said about the current worktree's pull request: submitted reviews, inline comment threads with file, line and ids, and conversation comments. Open threads only unless you ask for resolved ones. pr_reply and pr_resolve_thread take a thread's id.",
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
  agentTool({
    name: 'github_pull_create',
    description: "Opens a pull request from the current worktree's branch, pushing the branch first if origin doesn't have all of it, and links it to the worktree. Posts publicly as the user. The user is asked first.",
    input: z.object({
      title: z.string().trim().min(1).describe("The pull request's title."),
      body: z.string().optional().describe('Its description, in GitHub Markdown.'),
      base: z.string().min(1).optional().describe("The branch to merge into (default: the project's default branch)."),
      draft: z.boolean().optional().describe('Open it as a draft (default: false).'),
    }),
    risk: 'write',
    approval: 'ask',
    asked: ({ title, base, draft, body }, { worktreeId }) => {
      const head = github.head(worktreeId)
      const push = head.branch && head.needsPush ? { push: `${head.branch} to origin first` } : {}
      return { title, head: head.branch ?? 'detached HEAD', base: base ?? github.defaultBase(worktreeId), draft: draft ?? false, ...push, body }
    },
    row: (_input, output) => {
      const number = openedNumber(output)
      return { verb: 'opened', action: 'open', subject: number != null ? `PR #${number}` : 'a pull request' }
    },
    handler: async (input, { worktreeId }): Promise<Opened> => {
      const pr = await writing(() => github.createPull(worktreeId, input))
      return { number: pr.number, url: pr.url, title: pr.title, state: pr.state }
    },
  }),
  agentTool({
    name: 'pr_edit',
    description: "Rewrites the current worktree's pull request's title, description, or both, as the user. Only the fields given change. Read it with pr_overview first: a field someone changed on GitHub since then isn't overwritten. The user is asked first.",
    input: z.object({
      title: z.string().trim().min(1).optional().describe('The new title.'),
      body: z.string().optional().describe('The new description, in GitHub Markdown, replacing the whole of the old one.'),
    }).refine((edit) => edit.title !== undefined || edit.body !== undefined, 'Give a title, a body or both.'),
    risk: 'write',
    approval: 'ask',
    row: () => ({ verb: 'edited', action: 'edit', subject: 'the PR' }),
    handler: async ({ title, body }, { worktreeId }) => {
      const pull = await reading(() => github.lastRead(worktreeId))
      if (!pull) return NO_PULL
      const base = { title: pull.pull?.title, body: pull.pull?.body ?? null }
      await writing(() => github.writes().edit(pull, { title, body }, base).catch((error: unknown) => {
        if (!(error instanceof HttpError) || error.code !== 'pull_edited') throw error
        throw new ToolError(`Someone changed the pull request's ${editedWords(error)} on GitHub since you read it. Read it again with pr_overview before editing it.`)
      }))
      return `Edited pull request #${pull.number}.`
    },
  }),
  agentTool({
    name: 'pr_reply',
    description: "Replies to a review thread on the current worktree's pull request, posting publicly as the user. Take the thread's id from pr_review_comments. The user is asked first.",
    input: z.object({
      threadId: z.string().min(1).describe("The thread's id, from pr_review_comments."),
      body: z.string().trim().min(1).describe('The reply, in GitHub Markdown.'),
    }),
    risk: 'write',
    approval: 'ask',
    row: ({ threadId }) => {
      const place = github.threadPlace(threadId)
      return { verb: 'replied', action: 'reply', subject: place?.path ? `on ${at(place)}` : `on thread ${threadId}` }
    },
    handler: async ({ threadId, body }, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail(worktreeId))
      if (!pull) return NO_PULL
      const thread = threadOf(pull, threadId)
      const commentId = thread.comments.find((c) => c.databaseId != null)?.databaseId
      if (commentId == null) throw new ToolError("GitHub hasn't said which comments this thread holds yet. Try again shortly.")
      await writing(() => github.writes().reply(pull, commentId, body))
      return `Replied on ${at(thread)} in pull request #${pull.number}.`
    },
  }),
  agentTool({
    name: 'pr_resolve_thread',
    description: "Marks a review thread on the current worktree's pull request resolved, as the user. Take the thread's id from pr_review_comments. The user is asked first.",
    input: z.object({ threadId: z.string().min(1).describe("The thread's id, from pr_review_comments.") }),
    risk: 'write',
    approval: 'ask',
    row: ({ threadId }) => {
      const place = github.threadPlace(threadId)
      return { verb: 'resolved', action: 'resolve', subject: place?.path ? `a thread on ${place.path}` : `thread ${threadId}` }
    },
    handler: async ({ threadId }, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail(worktreeId))
      if (!pull) return NO_PULL
      const thread = threadOf(pull, threadId)
      await writing(() => github.writes().resolve(pull, thread.threadId, true))
      return `Resolved the thread on ${at(thread)} in pull request #${pull.number}.`
    },
  }),
  agentTool({
    name: 'pr_comment',
    description: "Comments on the current worktree's pull request's conversation, posting publicly as the user. For a summary or status, not a reply to a review thread. The user is asked first.",
    input: z.object({ body: z.string().trim().min(1).describe('The comment, in GitHub Markdown.') }),
    risk: 'write',
    approval: 'ask',
    row: () => ({ verb: 'commented', action: 'comment', subject: 'on the PR' }),
    handler: async ({ body }, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail(worktreeId))
      if (!pull) return NO_PULL
      await writing(() => github.writes().comment(pull, body))
      return `Commented on pull request #${pull.number}.`
    },
  }),
]
