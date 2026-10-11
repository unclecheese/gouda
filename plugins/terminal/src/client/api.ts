/** The slice of the renderer's API client the Terminal tool needs. */
export type TerminalApi = {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: unknown): Promise<T>
  del<T>(path: string): Promise<T>
  on(channel: string, handler: (payload: any, channel: string) => void): () => void
  socketUrl(path: string): string
}

/** The slice of the renderer's API client the Dev server section of Project settings needs. */
export type DevServerSettingsApi = {
  get<T>(path: string): Promise<T>
  patch<T>(path: string, body: unknown): Promise<T>
}
