import { z } from 'zod'
import { agentTool, ToolError, type AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import type { PullRequest } from '@gouda/protocol/domain.ts'
import { HttpError } from '@gouda/server/http.ts'
import { canMerge, MERGE_METHODS, REVIEW_EVENTS, SIDES, type Check, type Comment, type CreatePullInput, type Label, type MergeMethod, type MergeSettings, type PullDetail, type PullFile, type PullFiles, type Review, type ReviewEvent, type Thread } from '../contract.ts'
import { checkStates, checksReport, count } from './checks.ts'
import { plainText } from './context.ts'
import type { WorktreePull } from './pulls.ts'
import { plain, textVersion, type PullWrites, type ReviewComment } from './writes.ts'

type Place = { path: string | null; line: number | null }

/** The pull request a tool acts on: the worktree's own, or with `pr`, another on its stack. */
export type PullTarget = { worktreeId: string; pr?: number }

/** The pull request, read fresh from GitHub (the mirror answers when it can't be reached), or null when the worktree has none. */
export type PullAccess = {
  pullDetail(target: PullTarget): Promise<WorktreePull<PullDetail> | null>
  /** The pull request as Gouda last read it, asking GitHub only when it never has. */
  lastRead(target: PullTarget): Promise<WorktreePull<PullDetail> | null>
  /** The same without asking GitHub at all: null when Gouda has never read it. */
  mirrored(target: PullTarget): WorktreePull<PullDetail> | null
  /** What a repo lets pull requests merge with, read once an hour. */
  mergeSettings(repo: string): Promise<MergeSettings>
  /** The same while Gouda holds them, without asking GitHub. */
  heldMergeSettings(repo: string): MergeSettings | null
  /** The files it changes, with their patches. */
  pullFiles(target: PullTarget): Promise<WorktreePull<PullFiles> | null>
  /** What Gouda posts to pull requests as the user. */
  writes(): PullWrites
  /** Opens a pull request from the worktree's branch, pushing it first when it needs to, and links it. */
  createPull(worktreeId: string, input: CreatePullInput): Promise<PullRequest>
  /** The branch a pull request from the worktree goes into unless another is named. */
  defaultBase(worktreeId: string): string
  /** The worktree's branch as last read, the remote it pushes to, and whether that remote is missing any of it, so it would be pushed first. */
  head(worktreeId: string): { branch: string | null; remote: string; needsPush: boolean }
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
  node_id_unknown: "Gouda hasn't finished reading this pull request. Read it with pr_overview, then try again.",
  head_sha_unknown: "Gouda hasn't finished reading this pull request. Read it with pr_overview, then try again.",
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
const merging = asking({ ...WRITE_FAILURES, head_moved: 'New commits arrived on the pull request since the user was asked. Check them before merging.' })

const words = (code: string) => code.toLowerCase().replaceAll('_', ' ')
const indent = (text: string, by: string) => text.split('\n').map((line, i) => (i === 0 || !line ? line : `${by}${line}`)).join('\n')
const said = (html: string | null) => (html ? plainText(html) : '')
const short = (sha: string) => sha.slice(0, 7)
const listed = (names: readonly string[] | undefined) => (names?.length ? names.join(', ') : undefined)

function overview({ number, url, pull }: WorktreePull<PullDetail>): string {
  if (!pull) return `Pull request #${number}\n${url}`
  const body = plain(pull.body).trim()
  return [
    `Pull request #${number}: ${pull.title}`,
    url,
    `State: ${pull.state}${pull.draft ? ', draft' : ''}`,
    `Branch: ${pull.headRef ?? '?'} into ${pull.baseRef ?? '?'}`,
    ...(pull.author ? [`Author: ${pull.author}`] : []),
    ...(pull.reviewDecision ? [`Review decision: ${words(pull.reviewDecision)}`] : []),
    ...(pull.mergeStateStatus ? [`Merge state: ${words(pull.mergeStateStatus)}`] : []),
    `Edit version: ${textVersion(pull)}`,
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

/** Why GitHub won't merge a pull request in its merge state, in a sentence. */
function unmergeable(status: string | null, base: string | null): string {
  switch (status) {
    case 'BLOCKED':
      return "required reviews or checks haven't passed."
    case 'BEHIND':
      return `its branch is behind ${base ?? 'its base'} and needs updating first.`
    case 'DIRTY':
      return 'it has conflicts with its base to resolve first.'
    case 'DRAFT':
      return "it's a draft. Mark it ready for review first."
    default:
      return "GitHub hasn't worked out whether it can merge yet. Try again in a few seconds."
  }
}

const MERGED_BY: Record<MergeMethod, string> = { merge: 'with a merge commit', squash: 'by squashing', rebase: 'by rebasing' }

function checksLine(checks: readonly Check[]): string {
  const { passed, failed, pending } = checkStates(checks, null).checks
  const parts = ([[passed, 'passed'], [failed, 'failed'], [pending, 'pending']] as const).filter(([names]) => names.length)
  return parts.map(([names, word]) => `${names.length} ${word}`).join(', ') || 'none'
}

/** The fields a pr_merge card shows. `commitId`, the full head commit, stays off the card, and the merge insists on it. */
type MergeAsked = { pullRequest?: string; mergeMethod?: MergeMethod; commit?: string; checks?: string; review?: string; commitId?: string }

const pullLine = (pull: WorktreePull<PullDetail> | null) => (pull?.pull ? `#${pull.number} ${pull.pull.title}` : undefined)

/** The input every tool on a pull request takes, for a pull request on the worktree's stack other than its own. */
const onPull = {
  pr: z.number().int().positive().optional().describe("Another pull request on the worktree's gh stack, by number, instead of the worktree's own. stack_overview lists them."),
}

/** The subject of a tool's row: the worktree's pull request, or the stack's one it named. */
const pullSubject = (pr: number | undefined, own = 'the PR') => (pr == null ? own : `PR #${pr}`)

/** The pull request a card names, when it isn't the worktree's own. */
const named = (pr: number | undefined) => (pr == null ? {} : { pullRequest: `#${pr}` })

/** A call's input as its card shows it, naming the pull request first when it isn't the worktree's own. */
const namingPull = <Input extends { pr?: number }>({ pr, ...input }: Input) => ({ ...named(pr), ...input })

const reviewCommentInput = z.object({
  path: z.string().min(1).describe("The file's path, relative to the repository root."),
  line: z.number().int().positive().describe("The line to comment on: in the file's new version, or its old one with side LEFT."),
  side: z.enum(SIDES).optional().describe('RIGHT (default) for a line of the new version, LEFT for a deleted line of the old one.'),
  startLine: z.number().int().positive().optional().describe('For a comment on several lines, the first of them, before line.'),
  body: z.string().trim().min(1).describe('The comment, in GitHub Markdown.'),
}).refine((c) => c.startLine === undefined || c.startLine < c.line, 'startLine comes before line.')

type ReviewCommentInput = z.output<typeof reviewCommentInput>

const toReviewComment = ({ path, line, side = 'RIGHT', startLine, body }: ReviewCommentInput): ReviewComment =>
  ({ path, line, side, ...(startLine !== undefined ? { startLine, startSide: side } : {}), body })

const commentPlace = ({ path, line, side, startLine }: ReviewCommentInput) => `${path}:${startLine !== undefined ? `${startLine}-` : ''}${line}${side === 'LEFT' ? ' (old side)' : ''}`

/** A review's body, then each inline comment on a line of its own, for the card. */
function reviewText(body: string, comments: readonly ReviewCommentInput[]): string {
  const inline = comments.length ? `Inline comments:\n${comments.map((c) => `- ${commentPlace(c)}: ${indent(c.body, '  ')}`).join('\n')}` : ''
  return [body.trim(), inline].filter(Boolean).join('\n\n')
}

const REVIEWED: Record<ReviewEvent, string> = { APPROVE: 'approved it', REQUEST_CHANGES: 'requested changes', COMMENT: 'commented' }

const labelsLine = (number: number, labels: readonly Label[]) =>
  labels.length ? `Pull request #${number} is labelled ${labels.map((l) => l.name).join(', ')}.` : `Pull request #${number} has no labels.`

/** The fields an edit found changed on GitHub, from its `pull_edited` refusal, as words. */
const editedWords = (error: HttpError) => {
  const fields = Object.keys((error.details.current ?? {}) as object).map((field) => TEXT_FIELD_WORDS[field] ?? field)
  return fields.join(' and ') || 'title or description'
}

export const pullRequestTools = (github: PullAccess): AgentTool[] => [
  agentTool({
    name: 'pr_overview',
    description: "The current worktree's pull request: title, number, state, draft, base and head branches, body, review decision and URL.",
    input: z.object(onPull),
    risk: 'read',
    row: ({ pr }) => ({ verb: 'read', subject: pullSubject(pr, 'pull request') }),
    handler: async ({ pr }, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail({ worktreeId, pr }))
      return pull ? overview(pull) : NO_PULL
    },
  }),
  agentTool({
    name: 'pr_checks',
    description: "The CI checks on the current worktree's pull request, read fresh from GitHub, with the failing ones called out and pending ones marked. A pull request with no checks is not the same as a green one.",
    input: z.object(onPull),
    risk: 'read',
    row: ({ pr }) => ({ verb: 'checked', subject: pr == null ? 'PR checks' : `PR #${pr} checks` }),
    handler: async ({ pr }, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail({ worktreeId, pr }))
      return pull ? checksReport(pull.number, pull.checks, pull.pull?.headSha ?? null) : NO_PULL
    },
  }),
  agentTool({
    name: 'pr_review_comments',
    description: "What reviewers said about the current worktree's pull request: submitted reviews, inline comment threads with file, line and ids, and conversation comments. Open threads only unless you ask for resolved ones. pr_reply and pr_resolve_thread take a thread's id.",
    input: z.object({ ...onPull, includeResolved: z.boolean().optional().describe('Include threads a reviewer has marked resolved (default: false).') }),
    risk: 'read',
    row: ({ pr }) => ({ verb: 'read', subject: pr == null ? 'review comments' : `review comments on PR #${pr}` }),
    handler: async ({ includeResolved = false, pr }, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail({ worktreeId, pr }))
      return pull ? reviewComments(pull, includeResolved) : NO_PULL
    },
  }),
  agentTool({
    name: 'pr_changed_files',
    description: "The files the current worktree's pull request changes, with additions and deletions. Give a path for that file's patch.",
    input: z.object({ ...onPull, path: z.string().min(1).optional().describe("A changed file's path, relative to the repository root, for its patch.") }),
    risk: 'read',
    row: ({ path, pr }) => ({ verb: 'read', subject: `${path ? `PR diff of ${path}` : 'changed files'}${pr == null ? '' : ` on PR #${pr}`}` }),
    handler: async ({ path, pr }, { worktreeId }) => {
      const pull = await reading(() => github.pullFiles({ worktreeId, pr }))
      if (!pull) return NO_PULL
      return path ? filePatch(pull, path) : changedFiles(pull)
    },
  }),
  agentTool({
    name: 'github_pull_create',
    description: "Opens a pull request from the current worktree's branch, pushing the branch first if its push remote doesn't have all of it, and links it to the worktree. Posts publicly as the user. The user is asked first.",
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
      const push = head.branch && head.needsPush ? { push: `${head.branch} to ${head.remote} first` } : {}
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
    description: "Rewrites the current worktree's pull request's title, description, or both, as the user. Only the fields given change. Read it with pr_overview first and pass the edit version it gave: a field someone changed on GitHub since then isn't overwritten. The user is asked first.",
    input: z.object({
      ...onPull,
      version: z.string().min(1).describe('The edit version pr_overview gave with the title and description you started from.'),
      title: z.string().trim().min(1).optional().describe('The new title.'),
      body: z.string().optional().describe('The new description, in GitHub Markdown, replacing the whole of the old one.'),
    }).refine((edit) => edit.title !== undefined || edit.body !== undefined, 'Give a title, a body or both.'),
    risk: 'write',
    approval: 'ask',
    asked: ({ title, body, pr }) => ({ ...named(pr), title, body }),
    row: ({ pr }) => ({ verb: 'edited', action: 'edit', subject: pullSubject(pr) }),
    handler: async ({ version, title, body, pr }, { worktreeId }) => {
      const pull = await reading(() => github.lastRead({ worktreeId, pr }))
      if (!pull) return NO_PULL
      const written = await writing(() => github.writes().edit(pull, { title, body }, { version }).catch((error: unknown) => {
        if (!(error instanceof HttpError) || error.code !== 'pull_edited') throw error
        throw new ToolError(`Someone changed the pull request's ${editedWords(error)} on GitHub since you read it. Read it again with pr_overview before editing it.`)
      }))
      return `Edited pull request #${pull.number}. Its edit version is now ${textVersion(written)}.`
    },
  }),
  agentTool({
    name: 'pr_reply',
    description: "Replies to a review thread on the current worktree's pull request, posting publicly as the user. Take the thread's id from pr_review_comments. The user is asked first.",
    input: z.object({
      ...onPull,
      threadId: z.string().min(1).describe("The thread's id, from pr_review_comments."),
      body: z.string().trim().min(1).describe('The reply, in GitHub Markdown.'),
    }),
    risk: 'write',
    approval: 'ask',
    asked: namingPull,
    row: ({ threadId }) => {
      const place = github.threadPlace(threadId)
      return { verb: 'replied', action: 'reply', subject: place?.path ? `on ${at(place)}` : `on thread ${threadId}` }
    },
    handler: async ({ threadId, body, pr }, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail({ worktreeId, pr }))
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
    input: z.object({ ...onPull, threadId: z.string().min(1).describe("The thread's id, from pr_review_comments.") }),
    risk: 'write',
    approval: 'ask',
    asked: namingPull,
    row: ({ threadId }) => {
      const place = github.threadPlace(threadId)
      return { verb: 'resolved', action: 'resolve', subject: place?.path ? `a thread on ${place.path}` : `thread ${threadId}` }
    },
    handler: async ({ threadId, pr }, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail({ worktreeId, pr }))
      if (!pull) return NO_PULL
      const thread = threadOf(pull, threadId)
      await writing(() => github.writes().resolve(pull, thread.threadId, true))
      return `Resolved the thread on ${at(thread)} in pull request #${pull.number}.`
    },
  }),
  agentTool({
    name: 'pr_comment',
    description: "Comments on the current worktree's pull request's conversation, posting publicly as the user. For a summary or status, not a reply to a review thread. The user is asked first.",
    input: z.object({ ...onPull, body: z.string().trim().min(1).describe('The comment, in GitHub Markdown.') }),
    risk: 'write',
    approval: 'ask',
    asked: namingPull,
    row: ({ pr }) => ({ verb: 'commented', action: 'comment', subject: `on ${pullSubject(pr)}` }),
    handler: async ({ body, pr }, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail({ worktreeId, pr }))
      if (!pull) return NO_PULL
      await writing(() => github.writes().comment(pull, body))
      return `Commented on pull request #${pull.number}.`
    },
  }),
  agentTool({
    name: 'pr_set_labels',
    description: "Adds labels to the current worktree's pull request, removes them, or both, as the user. A label to remove that it doesn't have is skipped. The user is asked first.",
    input: z.object({
      ...onPull,
      add: z.array(z.string().trim().min(1)).optional().describe('Labels to add, by name.'),
      remove: z.array(z.string().trim().min(1)).optional().describe('Labels to remove, by name.'),
    }).refine(({ add, remove }) => add?.length || remove?.length, 'Give labels to add, to remove, or both.'),
    risk: 'write',
    approval: 'ask',
    asked: ({ add, remove, pr }) => ({ ...named(pr), addLabels: listed(add), removeLabels: listed(remove) }),
    row: ({ pr }) => ({ verb: 'labelled', action: 'label', subject: pullSubject(pr) }),
    handler: async ({ add = [], remove = [], pr }, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail({ worktreeId, pr }))
      if (!pull) return NO_PULL
      const removing = remove.flatMap((name) => pull.labels.filter((l) => l.name.toLowerCase() === name.toLowerCase()).map((l) => l.name))
      let labels = pull.labels
      if (add.length) labels = await writing(() => github.writes().addLabels(pull, add))
      for (const name of removing) labels = await writing(() => github.writes().removeLabel(pull, name))
      return labelsLine(pull.number, labels)
    },
  }),
  agentTool({
    name: 'pr_request_review',
    description: "Requests reviews on the current worktree's pull request from people, by login, and teams, by slug, as the user. The user is asked first.",
    input: z.object({
      ...onPull,
      logins: z.array(z.string().trim().min(1)).optional().describe("Reviewers' GitHub logins."),
      teams: z.array(z.string().trim().min(1)).optional().describe("Teams' slugs, such as core for @acme/core."),
    }).refine(({ logins, teams }) => logins?.length || teams?.length, 'Give logins, teams, or both.'),
    risk: 'write',
    approval: 'ask',
    asked: ({ logins, teams, pr }) => ({ ...named(pr), reviewers: listed(logins), teamReviewers: listed(teams) }),
    row: ({ pr }) => ({ verb: 'requested', action: 'request', subject: `reviews on ${pullSubject(pr)}` }),
    handler: async ({ logins, teams, pr }, { worktreeId }) => {
      const pull = await reading(() => github.lastRead({ worktreeId, pr }))
      if (!pull) return NO_PULL
      const requested = await writing(() => github.writes().requestReviewers(pull, { logins, teams }))
      const waiting = [...requested.reviewers, ...requested.teams.map((team) => `the ${team.name} team`)]
      return `Requested reviews on pull request #${pull.number}. It waits on ${waiting.join(', ') || 'no one'}.`
    },
  }),
  agentTool({
    name: 'pr_mark_ready',
    description: "Marks the current worktree's pull request ready for review, or converts it back to a draft, as the user. The user is asked first.",
    input: z.object({ ...onPull, ready: z.boolean().describe('True to mark it ready for review, false to make it a draft.') }),
    risk: 'write',
    approval: 'ask',
    asked: namingPull,
    row: ({ ready, pr }) => (ready ? { verb: 'marked', action: 'mark', subject: `${pullSubject(pr)} ready for review` } : { verb: 'converted', action: 'convert', subject: `${pullSubject(pr)} to a draft` }),
    handler: async ({ ready, pr }, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail({ worktreeId, pr }))
      if (!pull) return NO_PULL
      if (pull.pull && pull.pull.draft !== ready) return `Pull request #${pull.number} is already ${ready ? 'ready for review' : 'a draft'}.`
      await writing(() => github.writes().setDraft(pull, !ready))
      return ready ? `Marked pull request #${pull.number} ready for review.` : `Converted pull request #${pull.number} to a draft.`
    },
  }),
  agentTool({
    name: 'pr_review',
    description: "Submits a review of the current worktree's pull request as the user: a verdict, its body and any inline comments, all at once, on the pull request's head commit. For reviewing someone else's pull request checked out in this worktree; GitHub doesn't let you approve or request changes on your own. The user is asked first.",
    input: z.object({
      ...onPull,
      event: z.enum(REVIEW_EVENTS).describe('The verdict.'),
      body: z.string().describe("The review's body, in GitHub Markdown. Request changes and Comment need one unless there are inline comments."),
      comments: z.array(reviewCommentInput).optional().describe('Inline comments on lines the pull request changes.'),
    }),
    risk: 'write',
    approval: 'ask',
    asked: ({ event, body, comments = [], pr }) => ({ ...named(pr), verdict: words(event), body: reviewText(body, comments) }),
    row: ({ pr }) => ({ verb: 'reviewed', action: 'review', subject: pullSubject(pr) }),
    handler: async ({ event, body, comments = [], pr }, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail({ worktreeId, pr }))
      if (!pull) return NO_PULL
      await writing(() => github.writes().review(pull, event, body, comments.map(toReviewComment)))
      const inline = comments.length ? `, with ${count(comments.length, 'inline comment')}` : ''
      return `Reviewed pull request #${pull.number}: ${REVIEWED[event]}${inline}.`
    },
  }),
  agentTool({
    name: 'pr_close',
    description: "Closes the current worktree's pull request without merging it, as the user. Only when the user has agreed to drop the work. The user is asked first.",
    input: z.object(onPull),
    risk: 'write',
    approval: 'ask',
    asked: ({ pr }, { worktreeId }) => ({ pullRequest: pullLine(github.mirrored({ worktreeId, pr })) }),
    row: ({ pr }) => ({ verb: 'closed', action: 'close', subject: pullSubject(pr) }),
    handler: async ({ pr }, { worktreeId }) => {
      const pull = await reading(() => github.pullDetail({ worktreeId, pr }))
      if (!pull) return NO_PULL
      if (pull.pull && pull.pull.state !== 'open') return `Pull request #${pull.number} is already ${pull.pull.state}.`
      await writing(() => github.writes().setState(pull, 'closed'))
      return `Closed pull request #${pull.number}.`
    },
  }),
  agentTool({
    name: 'pr_merge',
    description: "Merges the current worktree's pull request as the user, at the head commit the user is shown, and only when GitHub says it can merge. Read it with pr_overview and pr_checks first. The user is asked first.",
    input: z.object({ ...onPull, method: z.enum(MERGE_METHODS).optional().describe("How to merge (default: the user's default for the repository).") }),
    risk: 'write',
    approval: 'ask',
    beforeAsk: async ({ method, pr }, { worktreeId }) => {
      const pull = github.mirrored({ worktreeId, pr })
      if (pull && !method) await reading(() => github.mergeSettings(pull.repo))
    },
    asked: ({ method, pr }, { worktreeId }): MergeAsked => {
      const pull = github.mirrored({ worktreeId, pr })
      const detail = pull?.pull
      const held = pull ? github.heldMergeSettings(pull.repo) : null
      return {
        pullRequest: pullLine(pull),
        mergeMethod: method ?? held?.defaultMethod,
        commit: detail?.headSha ? short(detail.headSha) : undefined,
        checks: pull ? checksLine(pull.checks) : undefined,
        review: detail ? (detail.reviewDecision ? words(detail.reviewDecision) : 'none required') : undefined,
        commitId: detail?.headSha ?? undefined,
      }
    },
    row: ({ pr }) => ({ verb: 'merged', action: 'merge', subject: pullSubject(pr) }),
    handler: async ({ method, pr }, { worktreeId, allowed }) => {
      const pull = await reading(() => github.pullDetail({ worktreeId, pr }))
      if (!pull) return NO_PULL
      const detail = pull.pull
      if (detail && detail.state !== 'open') return `Pull request #${pull.number} is already ${detail.state}.`
      const { commitId: shown, mergeMethod } = (allowed ?? {}) as MergeAsked
      if (!shown || !detail?.headSha) throw new ToolError("Gouda hadn't read the pull request's head commit when it asked. Read it with pr_overview, then try again.")
      if (detail.headSha !== shown) {
        throw new ToolError(`New commits arrived on pull request #${pull.number} since the user was asked: its head is ${short(detail.headSha)}, not ${short(shown)}. Check them before merging.`)
      }
      if (!canMerge(detail.mergeStateStatus)) throw new ToolError(`Pull request #${pull.number} can't merge: ${unmergeable(detail.mergeStateStatus, detail.baseRef)}`)
      const settings = await reading(() => github.mergeSettings(pull.repo))
      const how = mergeMethod ?? method ?? settings.defaultMethod
      if (!settings.methods.includes(how)) throw new ToolError(`This repository doesn't allow ${how} merges. It allows ${settings.methods.join(', ')}.`)
      await merging(() => github.writes().merge(pull, how, shown))
      return `Merged pull request #${pull.number} at ${short(shown)} ${MERGED_BY[how]}.`
    },
  }),
]
