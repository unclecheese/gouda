/** The slice of the renderer's API client the stack views need. */
export type StacksApi = {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: unknown): Promise<T>
  put<T>(path: string, body: unknown): Promise<T>
  on(channel: string, handler: (payload: any, channel: string) => void): () => void
}
