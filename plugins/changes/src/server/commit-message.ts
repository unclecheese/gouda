import type { ChangedFile } from '../contract/changes.ts'

/** Roughly how many characters of diff Claude is shown. */
export const COMMIT_MESSAGE_BUDGET = 12_000

/** What the next commit takes: what's staged, or with nothing staged, every change, as commit all stages them. */
export type CommitScope = 'staged' | 'all'

/** One file in the commit, with how much of it moved. */
export type CommitFile = { path: string; from?: string; additions: number; deletions: number; untracked: boolean }

const inAll = (file: ChangedFile) => file.unstaged != null && file.unstaged !== 'conflicted'

/** The scope the next commit has, or null when it would take nothing. */
export function commitScope(files: readonly ChangedFile[]): CommitScope | null {
  if (files.some((file) => file.staged != null)) return 'staged'
  return files.some(inAll) ? 'all' : null
}

const sizeOf = (file: CommitFile) => file.additions + file.deletions

const SECRET_NAME = /^\.env|\.pem$|\.key$|^id_rsa|secret/i
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/**
 * Whether Claude may read the file's patch. A new file is only named, as is one whose name says it may hold a
 * secret, such as `.env` or `id_rsa`; an untracked one is often something nobody meant to commit.
 */
export const readable = (file: CommitFile): boolean =>
  !file.untracked && ![file.path, file.from].some((path) => path != null && SECRET_NAME.test(baseName(path)))

/** The files in `scope`, smallest first. */
export function commitFiles(files: readonly ChangedFile[], scope: CommitScope): CommitFile[] {
  return files
    .filter((file) => (scope === 'staged' ? file.staged != null : inAll(file)))
    .map((file) => ({
      path: file.path,
      ...(file.from != null ? { from: file.from } : {}),
      additions: file.additions,
      deletions: file.deletions,
      untracked: file.unstaged === 'untracked',
    }))
    .sort((a, b) => sizeOf(a) - sizeOf(b) || a.path.localeCompare(b.path))
}

const CHARS_PER_LINE = 60
const HEADER_CHARS = 160
const estimate = (file: CommitFile) => HEADER_CHARS + sizeOf(file) * CHARS_PER_LINE

/**
 * Which of `files`, smallest first, have their patches read, and which are only named. Many small files say more
 * about a change than part of a large one; the first is always read, so one enormous file is still shown in part.
 */
export function splitByBudget(files: readonly CommitFile[], budget = COMMIT_MESSAGE_BUDGET): { include: CommitFile[]; omit: CommitFile[] } {
  const include: CommitFile[] = []
  const omit: CommitFile[] = []
  let spent = 0
  for (const file of files) {
    const cost = estimate(file)
    if (include.length && spent + cost > budget) {
      omit.push(file)
    } else {
      include.push(file)
      spent += cost
    }
  }
  return { include, omit }
}

/** One `git diff` split into a patch per file, keyed by the path after the change, or before it for a deletion. */
export function splitPatch(diff: string): Map<string, string> {
  const patches = new Map<string, string>()
  for (const part of diff.split(/^diff --git /m).slice(1)) {
    const header = part.slice(0, part.includes('\n') ? part.indexOf('\n') : part.length)
    // Greedy, so the split falls on the last " b/"; a path git had to quote simply gets no patch.
    const paths = /^a\/(.+) b\/(.+)$/.exec(header.trim())
    if (!paths) continue
    const path = paths[2] === 'dev/null' ? paths[1]! : paths[2]!
    patches.set(path, `diff --git ${part}`.trimEnd())
  }
  return patches
}

export const COMMIT_MESSAGE_SYSTEM = [
  'You write git commit messages. You are given a branch name and the diff about to be committed.',
  'Answer with the commit message and nothing else: no code fence, no quotation marks, no preamble.',
  'The first line is the subject: imperative mood, under 72 characters, no trailing period.',
  'Then, only if the change needs it, a blank line and a short body saying why rather than what.',
  'Describe what the diff does. Do not invent a ticket number, an author, or a change you cannot see.',
].join('\n')

const fileLine = (file: CommitFile) => `- ${file.from != null ? `${file.from} → ` : ''}${file.path} +${file.additions} -${file.deletions}`

/** How many files the prompt names before it only counts the rest. */
const LISTED_FILES = 200

/**
 * The question: the branch, which files the commit takes, and as much of their patches as the budget holds.
 * `named` are the files whose patches Claude isn't shown at all.
 */
export function commitPrompt(args: {
  branch: string | null
  scope: CommitScope
  include: readonly CommitFile[]
  omit: readonly CommitFile[]
  named: readonly CommitFile[]
  patches: ReadonlyMap<string, string>
  budget?: number
}): string {
  const budget = args.budget ?? COMMIT_MESSAGE_BUDGET
  const files = [...args.named, ...args.include, ...args.omit]
  const lines = [
    `Branch: ${args.branch ?? 'detached HEAD'}`,
    args.scope === 'staged' ? 'Committing what is staged.' : 'Nothing is staged, so committing every change.',
    '',
    'Files:',
    ...files.slice(0, LISTED_FILES).map(fileLine),
    ...(files.length > LISTED_FILES ? [`… and ${files.length - LISTED_FILES} more`] : []),
  ]
  let spent = 0
  for (const file of args.include) {
    const patch = args.patches.get(file.path)
    const room = budget - spent
    if (!patch) continue
    if (room <= 0) break
    lines.push('', patch.length > room ? `${patch.slice(0, room)}\n… patch cut short` : patch)
    spent += Math.min(patch.length, room)
  }
  if (args.named.length) lines.push('', 'New files, and files whose names suggest secrets, are listed without their contents.')
  if (args.omit.length) lines.push('', `The last ${args.omit.length === 1 ? 'file' : `${args.omit.length} files`} above changed too; their patches didn’t fit.`)
  return lines.join('\n')
}

/** Claude's answer without the fence or wrapping quotes it sometimes adds anyway. Quotes inside the message stay. */
export function cleanCommitMessage(text: string): string {
  let message = text.trim()
  const fenced = /^```[\w-]*\r?\n([\s\S]*?)\r?\n?```$/.exec(message)
  if (fenced) message = fenced[1]!.trim()
  if (/^"[^"]*"$/.test(message) || /^'[^']*'$/.test(message)) message = message.slice(1, -1).trim()
  return message
}
