// Which changed files are tests, so a diff can leave them out.

/** Where tests live in most projects, for a project that hasn't named its own. */
export const DEFAULT_TEST_PATTERNS: readonly string[] = [
  '*.test.*',
  '*.spec.*',
  '*_test.*',
  '*_spec.*',
  'test_*.py',
  '__tests__/',
  '__mocks__/',
  '__snapshots__/',
  'test/',
  'tests/',
  'spec/',
  'e2e/',
  'testdata/',
]

/** Which changed files are tests, and whether a diff shows them. */
export type TestFilter = { isTest(path: string): boolean; shown(): boolean; show(shown: boolean): void }

/** A glob as a regular expression's source: `**` crosses folders, `*` and `?` don't, with `{a,b}` and `[abc]`. */
function globSource(glob: string): string {
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    if (c === '*' && glob[i + 1] === '*') {
      const folders = glob[i + 2] === '/'
      out += folders ? '(?:.*/)?' : '.*'
      i += folders ? 2 : 1
    } else if (c === '*') out += '[^/]*'
    else if (c === '?') out += '[^/]'
    else if (c === '{' && glob.indexOf('}', i) > i) {
      const end = glob.indexOf('}', i)
      out += `(?:${glob.slice(i + 1, end).split(',').map(globSource).join('|')})`
      i = end
    } else if (c === '[' && glob.indexOf(']', i + 2) > i) {
      const end = glob.indexOf(']', i + 2)
      const body = glob.slice(i + 1, end)
      out += `[${body.startsWith('!') ? `^${body.slice(1)}` : body}]`
      i = end
    } else out += c.replace(/[.+^$()|\\\]}{[]/, '\\$&')
  }
  return out
}

/**
 * One pattern as the expression a repo-relative path is tested with, or null for a blank line. `/…/` is a regular
 * expression. Otherwise it's a glob: one ending in `/` is a folder, and one with no other `/` matches at any depth.
 * Throws when it can't be read.
 */
function compile(line: string): RegExp | null {
  const pattern = line.trim()
  if (!pattern) return null
  if (pattern.length > 2 && pattern.startsWith('/') && pattern.endsWith('/')) return new RegExp(pattern.slice(1, -1))
  const folder = pattern.endsWith('/')
  const body = folder ? pattern.slice(0, -1) : pattern
  const anywhere = !body.includes('/')
  return new RegExp(`^${anywhere ? '(?:.*/)?' : ''}${globSource(body.replace(/^\//, ''))}${folder ? '/' : '$'}`)
}

/** Why a pattern can't be used, or null when it can. */
export function testPatternProblem(line: string): string | null {
  try {
    compile(line)
    return null
  } catch {
    return `${line.trim()} isn't a pattern Gouda can read.`
  }
}

/** Whether a repo-relative path is a test, by the project's patterns, or the defaults when it has none. A pattern that can't be read is left out. */
export function testMatcher(patterns: readonly string[] | null | undefined): (path: string) => boolean {
  const expressions = (patterns ?? DEFAULT_TEST_PATTERNS).flatMap((line) => {
    try {
      return [compile(line)].filter((re): re is RegExp => re != null)
    } catch {
      return []
    }
  })
  return (path) => expressions.some((re) => re.test(path))
}
