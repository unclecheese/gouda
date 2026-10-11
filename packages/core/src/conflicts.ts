import type { GitOperation } from '@gouda/protocol/domain.ts'

/** What each side did to a conflicted file, from porcelain v2's XY. Only both-modified and both-added have markers to edit. */
export type ConflictKind = 'both-modified' | 'both-added' | 'deleted-by-us' | 'deleted-by-them' | 'added-by-us' | 'added-by-them' | 'both-deleted'

const KINDS: Record<string, ConflictKind> = {
  UU: 'both-modified',
  AA: 'both-added',
  DU: 'deleted-by-us',
  UD: 'deleted-by-them',
  AU: 'added-by-us',
  UA: 'added-by-them',
  DD: 'both-deleted',
}

/** The kind an unmerged entry's XY names, or null for one that isn't unmerged. */
export const conflictKind = (xy: string): ConflictKind | null => KINDS[xy] ?? null

/** One side of a conflict, named for what it is, and the commit it comes from when there is one. */
export type ConflictSide = { label: string; sha?: string }

/** Git's two sides of a conflict, ours and theirs, each named for what it is. */
export type ConflictSides = { ours: ConflictSide; theirs: ConflictSide }

/** A commit, with the short name of a ref that points at it, and its subject. */
export type NamedCommit = { sha: string; name?: string | null; subject?: string }

/** What a worktree's conflict sides are read from. */
export type ConflictFacts = {
  operation: GitOperation | null
  /** The checked-out branch, or null when HEAD is detached. */
  branch: string | null
  head: string | null
  /** What a rebase replays onto. */
  onto?: NamedCommit | null
  /** The commit a merge brings in, a rebase or cherry-pick replays, or a revert undoes. */
  other?: NamedCommit | null
}

const short = (sha: string) => sha.slice(0, 7)

function commitSide(prefix: string, commit: NamedCommit | null | undefined): ConflictSide {
  if (!commit) return { label: prefix }
  return { label: [prefix, short(commit.sha), commit.subject].filter(Boolean).join(' '), sha: commit.sha }
}

function refSide(commit: NamedCommit | null | undefined, fallback: string): ConflictSide {
  return commit ? { label: commit.name || short(commit.sha), sha: commit.sha } : { label: fallback }
}

/**
 * Names git's ours and theirs for what they are, so neither reads as "ours" when it's the opposite: during a rebase,
 * ours is what's being rebased onto and theirs is your own commit. With no operation, as after a stash that
 * conflicted, they're your changes and the stash.
 */
export function conflictSides(facts: ConflictFacts): ConflictSides {
  if (!facts.operation) return { ours: { label: 'Your changes' }, theirs: { label: 'Stash' } }
  const current: ConflictSide = { label: facts.branch ?? (facts.head ? short(facts.head) : 'HEAD'), ...(facts.head ? { sha: facts.head } : {}) }
  switch (facts.operation) {
    case 'merge':
      return { ours: current, theirs: refSide(facts.other, 'Merged branch') }
    case 'rebase':
      return { ours: refSide(facts.onto, 'Upstream'), theirs: commitSide('Your commit', facts.other) }
    case 'cherry-pick':
      return { ours: current, theirs: commitSide('Picked commit', facts.other) }
    case 'revert':
      return { ours: current, theirs: commitSide('Revert of', facts.other) }
  }
}

const OPEN = /^<{7}(?: |$)/
const SEPARATOR = /^={7}$/
const CLOSE = /^>{7}(?: |$)/

/** How many whole conflict blocks `text` has, two- or three-way, and the 1-based line the first one opens on. */
export function conflictMarkers(text: string): { count: number; line: number | null } {
  let count = 0
  let first: number | null = null
  let open: number | null = null
  let separated = false
  text.split('\n').forEach((raw, index) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (OPEN.test(line)) {
      open = index + 1
      separated = false
    } else if (open != null && SEPARATOR.test(line)) {
      separated = true
    } else if (open != null && separated && CLOSE.test(line)) {
      count++
      first ??= open
      open = null
    }
  })
  return { count, line: first }
}
