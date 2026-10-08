import { rankBy } from '@gouda/ui/fuzzy.ts'

export const MAX_ROWS = 100

/** The best matches over the whole path, ties in listing order. An empty query keeps the listing's order. */
export function rankFiles(files: readonly string[], query: string): string[] {
  return rankBy(files, (path) => path, query.trim()).slice(0, MAX_ROWS)
}
