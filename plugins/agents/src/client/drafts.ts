import { createStore } from 'solid-js/store'

/** Each session's unsent composer text, kept while the composer is off screen. */
export function createDrafts() {
  const [drafts, setDrafts] = createStore<Record<string, string | undefined>>({})
  return {
    get: (sessionId: string): string => drafts[sessionId] ?? '',
    set: (sessionId: string, text: string): void => setDrafts(sessionId, text || undefined),
    /** Adds `text` to the end of the draft, a space apart from what's there, ready to type after. */
    insert(sessionId: string, text: string): void {
      const current = drafts[sessionId] ?? ''
      setDrafts(sessionId, `${current}${current && !/\s$/.test(current) ? ' ' : ''}${text} `)
    },
  }
}

export type Drafts = ReturnType<typeof createDrafts>
