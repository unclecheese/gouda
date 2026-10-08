/**
 * Every query character in order, case-insensitively. A hit right after the previous one scores 3,
 * one at the start of a word 2, any other 1. `null` means no match.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase()
  const t = text.toLowerCase()
  let score = 0
  let from = 0
  let last = -2
  for (const ch of q) {
    const found = t.indexOf(ch, from)
    if (found < 0) return null
    score += found === last + 1 ? 3 : found === 0 || /[\s:./_-]/.test(t[found - 1]!) ? 2 : 1
    last = found
    from = found + 1
  }
  return score
}

/** The items with a text matching `query`, best first by their best-scoring text, ties in their order. */
export function rankBy<T>(items: readonly T[], text: (item: T) => string | readonly string[], query: string): T[] {
  return items
    .flatMap((item, at) => {
      const texts = text(item)
      const scores = (typeof texts === 'string' ? [texts] : texts).map((t) => fuzzyScore(query, t)).filter((score) => score !== null)
      return scores.length ? [{ item, at, score: Math.max(...scores) }] : []
    })
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .map(({ item }) => item)
}
