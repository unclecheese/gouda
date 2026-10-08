import { fuzzyScore } from '@gouda/ui/fuzzy.ts'

export const MAX_ROWS = 100

/** The best matches over the whole path, ties in listing order. An empty query keeps the listing's order. */
export function rankFiles(files: readonly string[], query: string): string[] {
  const q = query.trim()
  if (!q) return files.slice(0, MAX_ROWS)
  return files
    .flatMap((path, at) => {
      const score = fuzzyScore(q, path)
      return score === null ? [] : [{ path, at, score }]
    })
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .slice(0, MAX_ROWS)
    .map((row) => row.path)
}
