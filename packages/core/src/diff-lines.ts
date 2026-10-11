import { parseHunkHeader, type DiffHunk } from './diff-hunk.ts'

/** A row of a unified diff. `eof` marks a line git follows with "\ No newline at end of file". */
export type DiffLine =
  | { kind: 'hunk' | 'note'; text: string }
  | { kind: 'context'; old: number; new: number; text: string; eof?: true }
  | { kind: 'del'; old: number; text: string; eof?: true }
  | { kind: 'add'; new: number; text: string; eof?: true }

/** An added or deleted row, the rows a patch of selected lines can pick. */
export const isChange = (row: DiffLine | undefined): row is Extract<DiffLine, { kind: 'add' | 'del' }> => row?.kind === 'add' || row?.kind === 'del'

type HunkLine = { raw: string; row: number; kind: 'context' | 'del' | 'add'; marker?: string }
type Hunk = { header: string; coords: DiffHunk; lines: HunkLine[] }
type FilePatch = { header: string[]; hunks: Hunk[] }

/** The diff's rows, and each file's header lines and hunks with the raw text of every line, so both count rows the same way. */
function scan(diff: string): { rows: DiffLine[]; files: FilePatch[] } {
  const rows: DiffLine[] = []
  const files: FilePatch[] = []
  let file: FilePatch | null = null
  let hunk: Hunk | null = null
  let oldNo = 0
  let newNo = 0
  for (const line of diff.split('\n')) {
    const coords = parseHunkHeader(line)
    if (coords) {
      if (!file) files.push((file = { header: [], hunks: [] }))
      hunk = { header: line, coords, lines: [] }
      file.hunks.push(hunk)
      oldNo = coords.oldStart
      newNo = coords.newStart
      rows.push({ kind: 'hunk', text: line })
    } else if (line.startsWith('diff --git') || line.startsWith('diff --cc')) {
      hunk = null
      files.push((file = { header: [line], hunks: [] }))
    } else if (!hunk) {
      if (line.startsWith('Binary files')) rows.push({ kind: 'note', text: 'Binary file' })
      if (!file) files.push((file = { header: [], hunks: [] }))
      file.header.push(line)
    } else if (line.startsWith('+')) {
      hunk.lines.push({ raw: line, row: rows.length, kind: 'add' })
      rows.push({ kind: 'add', new: newNo++, text: line.slice(1) })
    } else if (line.startsWith('-')) {
      hunk.lines.push({ raw: line, row: rows.length, kind: 'del' })
      rows.push({ kind: 'del', old: oldNo++, text: line.slice(1) })
    } else if (line.startsWith(' ')) {
      hunk.lines.push({ raw: line, row: rows.length, kind: 'context' })
      rows.push({ kind: 'context', old: oldNo++, new: newNo++, text: line.slice(1) })
    } else if (line.startsWith('\\')) {
      const last = hunk.lines.at(-1)
      if (last) {
        last.marker = line
        ;(rows[last.row] as { eof?: true }).eof = true
      }
    }
  }
  return { rows, files }
}

export function diffLines(diff: string): DiffLine[] {
  return scan(diff).rows
}

/** Staging applies the patch to the index; unstaging reverses it there, and discarding reverses it in the working tree. */
export type PatchAction = 'stage' | 'unstage' | 'discard'

/** `bad_lines`: nothing selected, or a selected row that isn't an added or deleted line. `whole_hunk_only`: part of a hunk beside a missing final newline. */
export type PatchRefusal = 'bad_lines' | 'whole_hunk_only'

const HUNK_COORDS = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/

/**
 * A patch of just the selected rows of `diff`, indexed as `diffLines` numbers them, for `git apply --recount`. Staging
 * drops the other additions and keeps the other deletions as context; unstaging and discarding, which apply it
 * reversed, do the opposite. Hunks with nothing selected are left out, and so are mode changes, which go with
 * whole-file staging.
 */
export function buildPatch(diff: string, selected: number[], action: PatchAction): { patch: string } | { refused: PatchRefusal } {
  const { rows, files } = scan(diff)
  const picked = new Set(selected)
  if (!picked.size || selected.some((row) => !Number.isInteger(row) || !isChange(rows[row]))) return { refused: 'bad_lines' }
  const forward = action === 'stage'
  const out: string[] = []
  for (const file of files) {
    const body: string[] = []
    // How far the side the patch doesn't anchor on has moved, from the hunks kept before this one.
    let offset = 0
    for (const hunk of file.hunks) {
      const changes = hunk.lines.filter((line) => line.kind !== 'context')
      const chosen = changes.filter((line) => picked.has(line.row)).length
      if (!chosen) continue
      if (chosen < changes.length && hunk.lines.some((line) => line.marker)) return { refused: 'whole_hunk_only' }
      const lines: string[] = []
      let oldLines = 0
      let newLines = 0
      for (const line of hunk.lines) {
        let raw: string | null = line.raw
        if (line.kind !== 'context' && !picked.has(line.row)) {
          const kept = forward ? line.kind === 'del' : line.kind === 'add'
          raw = kept ? ` ${line.raw.slice(1)}` : null
        }
        if (raw == null) continue
        if (raw[0] !== '+') oldLines++
        if (raw[0] !== '-') newLines++
        lines.push(raw)
        if (line.marker) lines.push(line.marker)
      }
      // A side with no lines names the line before where it would be.
      const at = (start: number, count: number) => (count ? start : start + 1)
      const from = (real: number, count: number) => (count ? real : real - 1)
      const oldStart = forward ? hunk.coords.oldStart : from(at(hunk.coords.newStart, hunk.coords.newLines) - offset, oldLines)
      const newStart = forward ? from(at(hunk.coords.oldStart, hunk.coords.oldLines) + offset, newLines) : hunk.coords.newStart
      offset += newLines - oldLines
      body.push(hunk.header.replace(HUNK_COORDS, `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`), ...lines)
    }
    if (body.length) out.push(...file.header.filter((line) => !/^(old|new) mode /.test(line)), ...body)
  }
  return { patch: out.join('\n') + '\n' }
}
