/** The slice of the renderer's API client the Changes tool needs. */
export type ChangesApi = {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: unknown): Promise<T>
  on(channel: string, handler: (payload: any, channel: string) => void): () => void
}
