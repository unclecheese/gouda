import { createStore } from 'solid-js/store'
import { withFiles, type DraftFile } from './promptFiles.ts'

/** Each session's unsent composer text and files, kept while the composer is off screen. */
export function createDrafts() {
  const [drafts, setDrafts] = createStore<Record<string, string | undefined>>({})
  const [files, setFiles] = createStore<Record<string, DraftFile[] | undefined>>({})
  return {
    get: (sessionId: string): string => drafts[sessionId] ?? '',
    set: (sessionId: string, text: string): void => setDrafts(sessionId, text || undefined),
    /** Adds `text` to the end of the draft, a space apart from what's there, ready to type after. */
    insert(sessionId: string, text: string): void {
      const current = drafts[sessionId] ?? ''
      setDrafts(sessionId, `${current}${current && !/\s$/.test(current) ? ' ' : ''}${text} `)
    },
    files: (sessionId: string): DraftFile[] => files[sessionId] ?? [],
    setFiles: (sessionId: string, list: DraftFile[]): void => setFiles(sessionId, list.length ? list : undefined),
    attach: (sessionId: string, added: DraftFile[]): void => setFiles(sessionId, withFiles(files[sessionId] ?? [], added)),
  }
}

export type Drafts = ReturnType<typeof createDrafts>
