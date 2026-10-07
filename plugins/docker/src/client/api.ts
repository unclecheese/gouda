/** The slice of the renderer's API client the Docker UI needs. */
export type DockerApi = {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: unknown): Promise<T>
  on(channel: string, handler: (payload: any, channel: string) => void): () => void
  socketUrl(path: string): string
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))
