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
  /** How many commits a rebase has replayed onto `onto` so far, which HEAD has on top of it. */
  replayed?: number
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

/** What a rebase has built so far: what it replays onto, plus the commits it's replayed on top. */
function rebasedSide(facts: ConflictFacts): ConflictSide {
  const onto = refSide(facts.onto, 'Upstream')
  const replayed = facts.replayed ?? 0
  if (!replayed || !facts.head) return onto
  return { label: `${onto.label} + ${replayed} replayed commit${replayed === 1 ? '' : 's'}`, sha: facts.head }
}

/**
 * Names git's ours and theirs for what they are, so neither reads as "ours" when it's the opposite: during a rebase,
 * ours is what's being rebased onto, with the commits replayed so far, and theirs is your own commit. With no
 * operation, as after a stash that conflicted, ours is the branch and theirs is the stashed changes.
 */
export function conflictSides(facts: ConflictFacts): ConflictSides {
  const current: ConflictSide = { label: facts.branch ?? (facts.head ? short(facts.head) : 'HEAD'), ...(facts.head ? { sha: facts.head } : {}) }
  switch (facts.operation) {
    case null:
      return { ours: current, theirs: { label: 'Stashed changes' } }
    case 'merge':
      return { ours: current, theirs: refSide(facts.other, 'Merged branch') }
    case 'rebase':
      return { ours: rebasedSide(facts), theirs: commitSide('Your commit', facts.other) }
    case 'cherry-pick':
      return { ours: current, theirs: commitSide('Picked commit', facts.other) }
    case 'revert':
      return { ours: current, theirs: commitSide('Revert of', facts.other) }
  }
}

const OPEN = /^<{7}(?: |$)/
const BASE = /^\|{7}(?: |$)/
const SEPARATOR = /^={7}$/
const CLOSE = /^>{7}(?: |$)/

/**
 * A whole conflict block: the 1-based lines of its markers, and the text after the opening and closing markers, which
 * names each side. `base` is the `|||||||` line a three-way block has.
 */
export type ConflictBlock = { open: number; base: number | null; separator: number; close: number; ours: string; theirs: string }

const label = (marker: string) => marker.slice(8)

/** The whole conflict blocks in `lines`, two- or three-way, in order. A marker that never closes a block is text. */
export function conflictBlocks(lines: readonly string[]): ConflictBlock[] {
  const blocks: ConflictBlock[] = []
  let block: { open: number; ours: string; base: number | null; separator: number | null } | null = null
  lines.forEach((raw, index) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (OPEN.test(line)) block = { open: index + 1, ours: label(line), base: null, separator: null }
    else if (!block) return
    else if (block.separator == null && block.base == null && BASE.test(line)) block.base = index + 1
    else if (block.separator == null && SEPARATOR.test(line)) block.separator = index + 1
    else if (block.separator != null && CLOSE.test(line)) {
      blocks.push({ open: block.open, base: block.base, separator: block.separator, close: index + 1, ours: block.ours, theirs: label(line) })
      block = null
    }
  })
  return blocks
}

/** How many whole conflict blocks `text` has, two- or three-way, and the 1-based line the first one opens on. */
export function conflictMarkers(text: string): { count: number; line: number | null } {
  const blocks = conflictBlocks(text.split('\n'))
  return { count: blocks.length, line: blocks[0]?.open ?? null }
}
