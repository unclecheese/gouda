import type { DatabaseSavedQuery } from '../contract.ts'

/** The slice of the renderer's API client the Database tool needs. */
export type DatabaseApi = {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: unknown): Promise<T>
  put<T>(path: string, body: unknown): Promise<T>
  del<T>(path: string): Promise<T>
  on(channel: string, handler: (payload: any, channel: string) => void): () => void
}

/** The slice of the renderer's API client the Database section of Project settings needs. */
export type DatabaseSettingsApi = {
  get<T>(path: string): Promise<T>
  patch<T>(path: string, body: unknown): Promise<T>
}

/** The saved queries whose name or notes contain `filter`, ignoring case. */
export const matchingQueries = (queries: readonly DatabaseSavedQuery[], filter: string): DatabaseSavedQuery[] => {
  const needle = filter.trim().toLowerCase()
  return queries.filter((query) => `${query.name}\n${query.notes}`.toLowerCase().includes(needle))
}

/** A saved query as a picker row: its name, and the first line of its notes. */
export const savedQueryLabel = (query: DatabaseSavedQuery): string =>
  query.notes.trim() ? `${query.name} — ${query.notes.trim().split('\n')[0]}` : query.name
