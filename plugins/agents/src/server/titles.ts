import type { ClaudeGenerator } from '@gouda/server/claude.ts'

export const TITLE_SYSTEM_PROMPT = `Generate a title that helps the user recognize this coding session later.

Identify the durable subject and the outcome the user wants. Ignore instructions about how the
agent should work, including models, tools, subagents, plans, reports, tests, commits, branches,
pull requests, monitoring, and output formats unless one of those is the subject.

Return one plain-text title and nothing else.
- Use 3-8 words.
- Use fewer than 50 characters.
- Prefer a compact noun phrase or a clear action phrase.
- Do not claim the work is complete.
- Do not copy and truncate the prompt.
- Do not add quotes, Markdown, labels, or trailing punctuation.`

const MAX_PROMPT_CHARS = 8_000
const TAIL_CHARS = 2_000
const OMITTED = '\n[middle omitted]\n'
const MAX_WORDS = 8
const MAX_CHARS = 50
const TITLE_TIMEOUT_MS = 30_000
const TITLE_MODEL = 'haiku'

const squeezed = (text: string): string => text.trim().replace(/\s+/g, ' ')

/** A prompt says enough to title its session once it runs to five words. */
export const titleable = (text: string): boolean => squeezed(text).split(' ').filter(Boolean).length >= 5

/** What Claude is asked to title: the first prompt, keeping the start and end of a long one. */
export function titlePrompt(text: string): string {
  if (text.length <= MAX_PROMPT_CHARS) return `First user request:\n${text}`
  const head = MAX_PROMPT_CHARS - TAIL_CHARS - OMITTED.length
  return `First user request:\n${text.slice(0, head)}${OMITTED}${text.slice(-TAIL_CHARS)}`
}

const WRAPPERS: Array<[string, string]> = [['"', '"'], ["'", "'"], ['`', '`'], ['“', '”'], ['‘', '’']]

/**
 * Claude's answer as a title: its first line without the fences, heading marks, list marks, labels and quotes it
 * sometimes adds, cut to eight words and 50 characters at a word, without trailing punctuation. Null when nothing is left.
 */
export function cleanTitle(answer: string): string | null {
  const line = answer.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !/^```[\w-]*$/.test(l)) ?? ''
  let title = line
    .replace(/^#{1,6}\s*/, '')
    .replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '')
    .replace(/^(?:session\s+)?title\s*:\s*/i, '')
    .trim()
  const wrapper = WRAPPERS.find(([open, close]) => title.length >= 2 && title.startsWith(open) && title.endsWith(close))
  if (wrapper) title = title.slice(1, -1).trim()
  title = squeezed(title).split(' ').slice(0, MAX_WORDS).join(' ')
  if (title.length > MAX_CHARS) {
    const cut = title.slice(0, MAX_CHARS)
    const space = cut.lastIndexOf(' ')
    title = space > 0 ? cut.slice(0, space) : cut
  }
  title = title.replace(/[.!?,;:]+$/u, '').trim()
  return title || null
}

export type TitleDeps = {
  generate: ClaudeGenerator
  /** Gives the session the title, unless the user has named it since. */
  apply(sessionId: string, title: string): void
}

/** Writes sessions' titles in the background, one at a time per session. */
export class SessionTitles {
  readonly #deps: TitleDeps
  readonly #running = new Map<string, { controller: AbortController; done: Promise<void> }>()

  constructor(deps: TitleDeps) {
    this.#deps = deps
  }

  /** Asks Claude for a title from the session's first prompt. A failure, or a prompt too short to title, leaves the title as it is. */
  start(sessionId: string, text: string, cwd: string): void {
    if (this.#running.has(sessionId) || !titleable(text)) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS)
    timer.unref()
    const done = this.#deps.generate({ system: TITLE_SYSTEM_PROMPT, prompt: titlePrompt(text), cwd, model: TITLE_MODEL, signal: controller.signal })
      .then(({ text: answer }) => {
        const title = cleanTitle(answer)
        if (title && !controller.signal.aborted) this.#deps.apply(sessionId, title)
      })
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timer)
        this.#running.delete(sessionId)
      })
    this.#running.set(sessionId, { controller, done })
  }

  /** Gives up on the session's title, waiting until the request has let go. */
  async cancel(sessionId: string): Promise<void> {
    const running = this.#running.get(sessionId)
    running?.controller.abort()
    await running?.done
  }

  async stop(): Promise<void> {
    await Promise.all([...this.#running.keys()].map((id) => this.cancel(id)))
  }
}
