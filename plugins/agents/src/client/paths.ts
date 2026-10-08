/**
 * A file named in text: `text.slice(start, end)` is the whole mention, line suffix included. `path` is
 * absolute, `~/`, or relative to the worktree without any leading `./`.
 */
export type FileRef = { start: number; end: number; path: string; line?: number; endLine?: number }

const SEGMENT = String.raw`[\p{L}\p{N}_.@+%~-]*[\p{L}\p{N}_@+%~-]`
const KNOWN = 'Makefile|Dockerfile|Containerfile|Gemfile|Rakefile|Procfile|Justfile|Brewfile|Jenkinsfile|Vagrantfile|LICENSE|CODEOWNERS'
/** A file name with an extension that starts with a letter, or a well-known name without one. */
const NAME = String.raw`(?:[\p{L}\p{N}_.@+%~-]*\.\p{L}[\p{L}\p{N}_]*|${KNOWN})`
/**
 * A path standing alone: after the start, a space, an opening bracket or quote, and before the end, a
 * space, closing punctuation, or a `:line` or `:line-line` suffix. It's absolute with two or more
 * segments, `~/`, or relative and ending in a file name. A path running on into `:id` or `/:id` is
 * something else, like a route.
 */
const PATH = new RegExp(
  String.raw`(?<=^|[\s([{<'"\x60=])(~\/(?:${SEGMENT}\/)*${SEGMENT}|\/(?:${SEGMENT}\/)+${SEGMENT}|(?:\.\/)?(?:${SEGMENT}\/)*${NAME})(?::(\d+)(?:-(\d+))?)?(?=$|[\s)\]}>'"\x60,;!?]|[.:](?:[\s)\]}>'"\x60]|$))`,
  'gu',
)

/** Whether `path` stands on its own, absolute or from the home folder, rather than relative to a worktree. */
export const isAbsolute = (path: string) => path.startsWith('/') || path.startsWith('~/')

/** Every file path mentioned in `text`, in order. */
export function findFileRefs(text: string): FileRef[] {
  const refs: FileRef[] = []
  for (const match of text.matchAll(PATH)) {
    const ref: FileRef = { start: match.index, end: match.index + match[0].length, path: match[1]!.replace(/^\.\//, '') }
    if (match[2]) ref.line = Number(match[2])
    if (match[3]) ref.endLine = Number(match[3])
    refs.push(ref)
  }
  return refs
}
