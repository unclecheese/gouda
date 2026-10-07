/** The slice of the renderer's API client the Database tool needs. */
export type DatabaseApi = {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: unknown): Promise<T>
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The slice of the renderer's API client the Database section of Project settings needs. */
export type DatabaseSettingsApi = {
  get<T>(path: string): Promise<T>
  patch<T>(path: string, body: unknown): Promise<T>
}
