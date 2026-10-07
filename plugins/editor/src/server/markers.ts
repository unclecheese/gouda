import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { Git } from '@gouda/server/git.ts'
import type { LineMarkerKind, LineMarkers, LineMarkerSet, LineRange } from '../contract/markers.ts'

/**
 * One source of gutter markers. `path` is relative to the worktree root and already confined to it.
 * The ranges are lines of the file as it is on disk now.
 */
export type LineMarkerProvider = {
  kind: LineMarkerKind
  ranges(worktree: Worktree, path: string): Promise<LineRange[]>
}

export type DiffHunk = { oldStart: number; oldLines: number; newStart: number; newLines: number }

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm

/** The hunk coordinates of a unified diff. */
export function diffHunks(patch: string): DiffHunk[] {
  return [...patch.matchAll(HUNK)].map((match) => ({
    oldStart: Number(match[1]),
    oldLines: match[2] === undefined ? 1 : Number(match[2]),
    newStart: Number(match[3]),
    newLines: match[4] === undefined ? 1 : Number(match[4]),
  }))
}

/** Sorted, with overlapping and adjacent ranges joined. */
export function normalizeRanges(ranges: readonly LineRange[]): LineRange[] {
  const sorted = ranges
    .filter((r) => Number.isInteger(r.from) && Number.isInteger(r.to) && r.from > 0 && r.to >= r.from)
    .map((r) => ({ ...r }))
    .sort((a, b) => a.from - b.from || a.to - b.to)
  const out: LineRange[] = []
  for (const range of sorted) {
    const last = out.at(-1)
    if (last && range.from <= last.to + 1) last.to = Math.max(last.to, range.to)
    else out.push(range)
  }
  return out
}

/** The new-side lines of a zero-context diff, which are exactly the lines it adds or changes. */
export function changedLineRanges(patch: string): LineRange[] {
  return normalizeRanges(diffHunks(patch).flatMap((h) => (h.newLines > 0 ? [{ from: h.newStart, to: h.newStart + h.newLines - 1 }] : [])))
}

/** The new-side lines a patch adds, read from its hunk bodies so that context lines don't count. */
export function addedLineRanges(patch: string): LineRange[] {
  const added: LineRange[] = []
  let line = 0
  for (const row of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (hunk) line = Number(hunk[1])
    else if (!line || row.startsWith('-') || row.startsWith('\\')) continue
    else if (row.startsWith('+')) added.push({ from: line, to: line++ })
    else line++
  }
  return normalizeRanges(added)
}

const within = (ranges: readonly LineRange[], from: number, to: number): LineRange[] =>
  ranges.flatMap((r) => {
    const start = Math.max(r.from, from)
    const end = Math.min(r.to, to)
    return start <= end ? [{ from: start, to: end }] : []
  })

/**
 * Carries line ranges of a file's old side through a zero-context diff onto its new side. Unchanged
 * lines keep their ranges, shifted. A changed block that touches a range is marked whole, since its
 * lines can't be matched one to one; inserted lines are not marked, and deleted ones drop out.
 */
export function translateLineRanges(ranges: readonly LineRange[], patch: string): LineRange[] {
  const source = normalizeRanges(ranges)
  if (!source.length) return []
  const out: LineRange[] = []
  let oldLine = 1
  let newLine = 1
  const carry = (to: number) => {
    for (const r of within(source, oldLine, to)) out.push({ from: newLine + r.from - oldLine, to: newLine + r.to - oldLine })
  }
  for (const hunk of diffHunks(patch)) {
    // A hunk with no old lines inserts after oldStart, and one with no new lines deletes after newStart.
    carry(hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1)
    if (hunk.oldLines > 0 && hunk.newLines > 0 && within(source, hunk.oldStart, hunk.oldStart + hunk.oldLines - 1).length) {
      out.push({ from: hunk.newStart, to: hunk.newStart + hunk.newLines - 1 })
    }
    oldLine = hunk.oldLines === 0 ? hunk.oldStart + 1 : hunk.oldStart + hunk.oldLines
    newLine = hunk.newLines === 0 ? hunk.newStart + 1 : hunk.newStart + hunk.newLines
  }
  carry(source.at(-1)!.to)
  return normalizeRanges(out)
}

/**
 * Where line `line` of a file's old side sits on the new side of a zero-context diff. A line in a
 * changed block lands on the block's first line, and a deleted line on the line that followed it.
 */
export function translateLine(line: number, patch: string): number {
  const carried = translateLineRanges([{ from: line, to: line }], patch)[0]
  if (carried) return carried.from
  const deletion = diffHunks(patch).find((h) => h.newLines === 0 && line >= h.oldStart && line < h.oldStart + h.oldLines)
  return deletion ? deletion.newStart + 1 : line
}

/**
 * `line` of the file at `path` as numbered at commit `from`, or in the index, carried onto the file on
 * disk. A commit git doesn't have can't be followed, so the line stays as it is.
 */
export async function workingLine(git: Git, worktree: Worktree, path: string, line: number, from: string): Promise<number> {
  const cwd = worktree.path
  const base: string[] = []
  if (from !== 'index') {
    const commit = await git.tryRun(cwd, ['rev-parse', '--verify', '--quiet', `${from}^{commit}`])
    if (!commit) return line
    base.push(commit)
  }
  const patch = await git.run(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0', ...base, '--', `:(literal)${path}`])
  return translateLine(line, patch)
}

const wholeFile = async (abs: string): Promise<LineRange[]> => {
  const text = await readFile(abs, 'utf8')
  const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
  return text && lines > 0 ? [{ from: 1, to: lines }] : []
}

/**
 * Lines that differ between HEAD and the file on disk, staged or not. An untracked file, or any file
 * before the first commit, is uncommitted throughout, unless git ignores it.
 */
export function uncommittedMarkers(git: Git): LineMarkerProvider {
  return {
    kind: 'uncommitted',
    async ranges(worktree, path) {
      const cwd = worktree.path
      const literal = `:(literal)${path}`
      const tracked = (await git.tryRun(cwd, ['ls-files', '--error-unmatch', '--', literal])) !== null
      const head = (await git.tryRun(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])) !== null
      if (tracked && head) {
        return changedLineRanges(await git.run(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0', 'HEAD', '--', literal]))
      }
      if (!tracked && (await git.tryRun(cwd, ['check-ignore', '--quiet', '--', path])) !== null) return []
      return wholeFile(join(cwd, path))
    },
  }
}

const identity = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')

/** The file's sha256 and identity, or null when it changed while being read. */
async function observe(abs: string): Promise<{ revision: string; identity: string } | null> {
  const file = await open(abs, 'r')
  try {
    const before = identity(await file.stat({ bigint: true }))
    const bytes = await file.readFile()
    const after = identity(await file.stat({ bigint: true }))
    return before === after ? { revision: createHash('sha256').update(bytes).digest('hex'), identity: after } : null
  } finally {
    await file.close()
  }
}

async function readProviders(providers: readonly LineMarkerProvider[], worktree: Worktree, path: string): Promise<LineMarkerSet[]> {
  const settled = await Promise.allSettled(providers.map(async (p) => ({ kind: p.kind, ranges: await p.ranges(worktree, path) })))
  const byKind = new Map<LineMarkerKind, LineRange[]>()
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue
    byKind.set(result.value.kind, [...(byKind.get(result.value.kind) ?? []), ...result.value.ranges])
  }
  return [...byKind].map(([kind, ranges]) => ({ kind, ranges: normalizeRanges(ranges) }))
}

/**
 * Markers for the file at `path`, provided it holds the text whose sha256 is `revision`. The file is
 * read before and after the providers run; if it isn't that text, or its bytes, inode or times moved
 * meanwhile, the answer is no markers rather than markers for some other text.
 */
export async function lineMarkers(
  providers: readonly LineMarkerProvider[],
  resolve: () => { worktree: Worktree; abs: string; path: string },
  revision: string,
): Promise<LineMarkers> {
  const stale: LineMarkers = { revision: null, markers: [] }
  const source = resolve()
  const before = await observe(source.abs).catch(() => null)
  if (!before || before.revision !== revision) return stale
  const markers = await readProviders(providers, source.worktree, source.path)
  try {
    const target = resolve()
    if (target.abs !== source.abs) return stale
    const after = await observe(target.abs)
    if (!after || after.revision !== before.revision || after.identity !== before.identity) return stale
  } catch {
    return stale
  }
  return { revision, markers }
}
