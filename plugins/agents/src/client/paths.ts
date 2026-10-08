/** A file named in text: `text.slice(start, end)` is the whole mention, line suffix included. */
export type FileRef = { start: number; end: number; path: string; line?: number; endLine?: number }

const SEGMENT = String.raw`[\p{L}\p{N}_.@+%~-]*[\p{L}\p{N}_@+%~-]`
/**
 * An absolute path of two or more segments, or a `~/` path, standing alone: after the start, a space,
 * an opening bracket or quote, and before the end, a space, closing punctuation, or a `:line` or
 * `:line-line` suffix. A path running on into `:id` or `/:id` is something else, like a route.
 */
const PATH = new RegExp(
  String.raw`(?<=^|[\s([{<'"\x60=])(~\/(?:${SEGMENT}\/)*${SEGMENT}|\/(?:${SEGMENT}\/)+${SEGMENT})(?::(\d+)(?:-(\d+))?)?(?=$|[\s)\]}>'"\x60,;!?]|[.:](?:[\s)\]}>'"\x60]|$))`,
  'gu',
)

/** Every file path mentioned in `text`, in order. */
export function findFileRefs(text: string): FileRef[] {
  const refs: FileRef[] = []
  for (const match of text.matchAll(PATH)) {
    const ref: FileRef = { start: match.index, end: match.index + match[0].length, path: match[1]! }
    if (match[2]) ref.line = Number(match[2])
    if (match[3]) ref.endLine = Number(match[3])
    refs.push(ref)
  }
  return refs
}
