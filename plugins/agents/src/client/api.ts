import type { RequestResolution } from '../contract/events.ts'

/** The slice of the renderer's API client the agents UI needs. */
export type AgentsApi = {
  get<T>(path: string): Promise<T>
  blob(path: string): Promise<Blob>
  post<T>(path: string, body?: unknown): Promise<T>
  put<T>(path: string, body: unknown): Promise<T>
  patch<T>(path: string, body: unknown): Promise<T>
  del<T>(path: string): Promise<T>
  on(channel: string, handler: (payload: any, channel: string) => void): () => void
}

/** Answers a request a session's turn is waiting on. */
export const answerRequest = (api: Pick<AgentsApi, 'post'>, sessionId: string, requestId: string, resolution: RequestResolution): Promise<unknown> =>
  api.post(`/v1/sessions/${encodeURIComponent(sessionId)}/requests/${encodeURIComponent(requestId)}`, resolution)

/** The bytes of an image a tool call showed. */
export const toolImage = (api: Pick<AgentsApi, 'blob'>, id: string): Promise<Blob> => api.blob(`/v1/agents/images/${encodeURIComponent(id)}`)
