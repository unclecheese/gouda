/** The slice of the renderer's API client the Editor tool needs. */
export type EditorApi = {
  get<T>(path: string): Promise<T>
  blob(path: string): Promise<Blob>
  put<T>(path: string, body: unknown): Promise<T>
  on(channel: string, handler: (payload: any, channel: string) => void): () => void
}
