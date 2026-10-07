/** The slice of the renderer's API client the Editor tool needs. */
export type EditorApi = {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: unknown): Promise<T>
  put<T>(path: string, body: unknown): Promise<T>
  del<T>(path: string): Promise<T>
  socketUrl(path: string): string
}
