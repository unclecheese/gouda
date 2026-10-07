export type SearchOptions = { caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean }

/** The body of `POST …/editor/search`. A blank query finds nothing. */
export type SearchQuery = { query: string; opts?: SearchOptions }

/** Where a match sits on its line: 1-based UTF-16 columns, `endCol` just past it. */
export type SearchMatch = { col: number; endCol: number }

/** A line with at least one match, each match in order. `preview` is the line, cut to 300 characters. */
export type SearchHit = { line: number; matches: SearchMatch[]; preview: string }

export type FileHits = { path: string; hits: SearchHit[] }

/** Matching lines grouped by file, in ripgrep's order. `truncated` when the search stopped at 2000 matches. */
export type SearchResult = { files: FileHits[]; truncated: boolean }

/**
 * Error codes a search answers with, besides the editor's own:
 * - `invalid_query` (400): the regular expression doesn't parse.
 * - `timeout` (504): ripgrep ran past 10s.
 * - `cancelled` (409): the request went away before ripgrep finished.
 * - `search_failed` (500): ripgrep couldn't start, failed or printed something unreadable.
 */
export type SearchErrorCode = 'invalid_query' | 'timeout' | 'cancelled' | 'search_failed'
