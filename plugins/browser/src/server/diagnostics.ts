// What a page logs, throws and fails to load, kept within a count and a byte budget. Pages control this text,
// so each entry is truncated before it's kept, and the oldest go first.

export type DiagnosticLimits = { entries: number; entryBytes: number; totalBytes: number }

const LIMITS: DiagnosticLimits = { entries: 200, entryBytes: 8 * 1024, totalBytes: 256 * 1024 }
const TRUNCATED = '… [truncated]'

/** The longest start of `text` within `bytes` of UTF-8, never splitting a code point. */
function prefixWithinBytes(text: string, bytes: number): string {
  let end = 0
  let used = 0
  for (const point of text) {
    const size = Buffer.byteLength(point)
    if (used + size > bytes) break
    used += size
    end += point.length
  }
  return text.slice(0, end)
}

type Entry = { kind: string; line: string; bytes: number }

export class BrowserDiagnostics {
  readonly #limits: DiagnosticLimits
  #entries: Entry[] = []
  #bytes = 0

  constructor(limits: DiagnosticLimits = LIMITS) {
    if (!Object.values(limits).every((value) => Number.isSafeInteger(value) && value > 0) ||
        Math.min(limits.entryBytes, limits.totalBytes) < Buffer.byteLength(TRUNCATED)) {
      throw new Error('Invalid browser diagnostic limits')
    }
    this.#limits = limits
  }

  append(kind: string, text: string): void {
    const budget = Math.min(this.#limits.entryBytes, this.#limits.totalBytes)
    const prefix = `[${prefixWithinBytes(kind, 32)}] `
    const fullBytes = Buffer.byteLength(prefix) + Buffer.byteLength(text)
    const line = fullBytes <= budget ? prefix + text :
      prefixWithinBytes(prefix, budget - Buffer.byteLength(TRUNCATED)) +
      prefixWithinBytes(text, Math.max(0, budget - Buffer.byteLength(prefix) - Buffer.byteLength(TRUNCATED))) + TRUNCATED
    const bytes = Buffer.byteLength(line)
    this.#entries.push({ kind, line, bytes })
    this.#bytes += bytes
    while (this.#entries.length > this.#limits.entries || this.#bytes > this.#limits.totalBytes) {
      this.#bytes -= this.#entries.shift()!.bytes
    }
  }

  /** The kept lines, oldest first, or only those whose kind `only` accepts. */
  lines(only?: (kind: string) => boolean): string[] {
    return this.#entries.filter((entry) => !only || only(entry.kind)).map((entry) => entry.line)
  }
}
