import { parseHunkHeader } from '@gouda/core/diff-hunk.ts'
import type { ChangedFile, FileStatus } from '../contract/changes.ts'

export type Side = 'staged' | 'unstaged'
export type Entry = { file: ChangedFile; status: FileStatus }

export function sections(files: ChangedFile[]): Record<Side, Entry[]> {
  return {
    staged: files.flatMap((file) => (file.staged ? [{ file, status: file.staged }] : [])),
    unstaged: files.flatMap((file) => (file.unstaged ? [{ file, status: file.unstaged }] : [])),
  }
}

const LETTERS: Record<FileStatus, string> = { modified: 'M', added: 'A', deleted: 'D', renamed: 'R', untracked: 'U', conflicted: '!' }

export const statusLetter = (status: FileStatus) => LETTERS[status]

export function splitPath(path: string): { dir: string; name: string } {
  const cut = path.lastIndexOf('/') + 1
  return { dir: path.slice(0, cut), name: path.slice(cut) }
}

export type DiffLine =
  | { kind: 'hunk' | 'note'; text: string }
  | { kind: 'context'; old: number; new: number; text: string }
  | { kind: 'del'; old: number; text: string }
  | { kind: 'add'; new: number; text: string }

export function diffLines(diff: string): DiffLine[] {
  const lines: DiffLine[] = []
  let inHunk = false
  let oldNo = 0
  let newNo = 0
  for (const line of diff.split('\n')) {
    const hunk = parseHunkHeader(line)
    if (hunk) {
      inHunk = true
      oldNo = hunk.oldStart
      newNo = hunk.newStart
      lines.push({ kind: 'hunk', text: line })
    } else if (!inHunk) {
      if (line.startsWith('Binary files')) lines.push({ kind: 'note', text: 'Binary file' })
    } else if (line.startsWith('+')) {
      lines.push({ kind: 'add', new: newNo++, text: line.slice(1) })
    } else if (line.startsWith('-')) {
      lines.push({ kind: 'del', old: oldNo++, text: line.slice(1) })
    } else if (line.startsWith(' ')) {
      lines.push({ kind: 'context', old: oldNo++, new: newNo++, text: line.slice(1) })
    } else if (line.startsWith('diff --git')) {
      inHunk = false
    }
  }
  return lines
}

/** Lines a diff leaves out: new-side lines `from` to `to` (to the end of the file when `to` is null), starting at old line `oldFrom`. */
export type DiffGap = { kind: 'gap'; from: number; to: number | null; oldFrom: number }
export type DiffRow = DiffLine | DiffGap

/** The diff's lines with a gap row wherever lines were left out: before, between and after the hunks. */
export function withGaps(lines: DiffLine[]): DiffRow[] {
  const rows: DiffRow[] = []
  let nextNew = 1
  let nextOld = 1
  let sawHunk = false
  for (const line of lines) {
    if (line.kind === 'hunk') {
      const hunk = parseHunkHeader(line.text)
      if (hunk) {
        if (hunk.newStart > nextNew) rows.push({ kind: 'gap', from: nextNew, to: hunk.newStart - 1, oldFrom: nextOld })
        sawHunk = true
      }
    }
    if (line.kind === 'context' || line.kind === 'add') nextNew = line.new + 1
    if (line.kind === 'context' || line.kind === 'del') nextOld = line.old + 1
    rows.push(line)
  }
  if (sawHunk) rows.push({ kind: 'gap', from: nextNew, to: null, oldFrom: nextOld })
  return rows
}

/** The new-side line of a diff's first change: its first added line, or the line where its first deletion was. */
export function firstChangedLine(rows: DiffRow[]): number | undefined {
  let next = 1
  for (const row of rows) {
    if (row.kind === 'hunk') next = Math.max(1, parseHunkHeader(row.text)?.newStart ?? next)
    else if (row.kind === 'context') next = row.new + 1
    else if (row.kind === 'add') return row.new
    else if (row.kind === 'del') return next
  }
  return undefined
}

/** A gap's lines as context, cut from the file's full new-side text. Empty when the gap runs past the end. */
export function expandGap(gap: DiffGap, text: string): DiffLine[] {
  const all = text.split('\n')
  if (all.at(-1) === '') all.pop()
  const last = Math.min(gap.to ?? all.length, all.length)
  const lines: DiffLine[] = []
  for (let n = gap.from; n <= last; n++) lines.push({ kind: 'context', old: gap.oldFrom + (n - gap.from), new: n, text: all[n - 1]! })
  return lines
}

export type RefKind = 'branch' | 'remote' | 'tag'

/** A full ref name as history shows it: `main`, `origin/main` or a tag's name. */
export function refLabel(ref: string): { name: string; kind: RefKind } {
  if (ref.startsWith('refs/heads/')) return { name: ref.slice(11), kind: 'branch' }
  if (ref.startsWith('refs/remotes/')) return { name: ref.slice(13), kind: 'remote' }
  return { name: ref.replace(/^refs\/tags\//, ''), kind: 'tag' }
}
