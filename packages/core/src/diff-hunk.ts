/** The line coordinates in a unified diff's `@@ -oldStart,oldLines +newStart,newLines @@` header. */
export type DiffHunk = { oldStart: number; oldLines: number; newStart: number; newLines: number }

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** The coordinates of a hunk header, or null when `line` isn't one. A count left out means one line. */
export function parseHunkHeader(line: string): DiffHunk | null {
  const match = HUNK.exec(line)
  if (!match) return null
  return {
    oldStart: Number(match[1]),
    oldLines: match[2] === undefined ? 1 : Number(match[2]),
    newStart: Number(match[3]),
    newLines: match[4] === undefined ? 1 : Number(match[4]),
  }
}
