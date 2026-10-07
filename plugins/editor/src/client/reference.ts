import type { EditorState } from '@codemirror/state'

/**
 * How a message to Claude points at code: `path` with nothing selected, otherwise `path:L` or
 * `path:L1-L2`. A selection ending at the start of a line doesn't take that line in.
 */
export function fileReference(path: string, state: EditorState): string {
  const { from, to, empty } = state.selection.main
  if (empty) return path
  const first = state.doc.lineAt(from)
  const last = state.doc.lineAt(to)
  const end = to === last.from && last.number > first.number ? last.number - 1 : last.number
  return end === first.number ? `${path}:${first.number}` : `${path}:${first.number}-${end}`
}
