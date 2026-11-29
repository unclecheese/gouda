/** The slice of the renderer's API client the API tool needs. */
export type ApiToolApi = {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: unknown, options?: { signal?: AbortSignal }): Promise<T>
  put<T>(path: string, body: unknown): Promise<T>
  del<T>(path: string): Promise<T>
  on(channel: string, handler: (payload: any, channel: string) => void): () => void
}
