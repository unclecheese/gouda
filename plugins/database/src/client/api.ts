import type { DatabaseSavedQuery } from '../contract.ts'

/** The slice of the renderer's API client the Database tool needs. */
export type DatabaseApi = {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: unknown): Promise<T>
  put<T>(path: string, body: unknown): Promise<T>
  del<T>(path: string): Promise<T>
  on(channel: string, handler: (payload: any, channel: string) => void): () => void
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The slice of the renderer's API client the Database section of Project settings needs. */
export type DatabaseSettingsApi = {
  get<T>(path: string): Promise<T>
  patch<T>(path: string, body: unknown): Promise<T>
}

/** A saved query as a picker row: its name, and the first line of its notes. */
export const savedQueryLabel = (query: DatabaseSavedQuery): string =>
  query.notes.trim() ? `${query.name} — ${query.notes.trim().split('\n')[0]}` : query.name
