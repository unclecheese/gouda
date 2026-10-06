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
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) {
      inHunk = true
      oldNo = Number(hunk[1])
      newNo = Number(hunk[2])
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
