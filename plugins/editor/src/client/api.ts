/** The slice of the renderer's API client the Editor tool needs. */
export type EditorApi = {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: unknown, options?: { signal?: AbortSignal }): Promise<T>
  put<T>(path: string, body: unknown): Promise<T>
}

/** Asks the Editor to open a file and, given a 1-based `line`, place the cursor there and centre it. */
export type EditorOpenRequest = { path: string; line?: number }

/** What another tool can ask of a mounted Editor: open a file, or show find in files. */
export type EditorRequest = { open: EditorOpenRequest } | { find: true }
