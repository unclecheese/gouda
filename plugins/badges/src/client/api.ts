/** The slice of the renderer's API client badges need. */
export type BadgesApi = {
  get<T>(path: string): Promise<T>
  put<T>(path: string, body: unknown): Promise<T>
  post<T>(path: string, body?: unknown): Promise<T>
  on(channel: string, handler: (payload: any, channel: string) => void): () => void
}
