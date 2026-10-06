// Project tile colours, tuned to read against the dark surfaces. Allocation follows agent-thing's
// allocateColour: first unused palette entry, then a deterministic fallback once it's exhausted.
export const PROJECT_PALETTE = [
  '#ff9357',
  '#4fc3f7',
  '#7ee787',
  '#d2a8ff',
  '#f2c14e',
  '#ff7b9c',
  '#56d4c4',
  '#a5b4fc',
  '#e8833a',
  '#9be9a8',
]

export function allocateColour(used: Iterable<string>, palette: string[] = PROJECT_PALETTE): string {
  const usedLower = new Set(Array.from(used, (c) => c.toLowerCase()))
  return palette.find((c) => !usedLower.has(c.toLowerCase())) ?? palette[usedLower.size % palette.length]!
}
