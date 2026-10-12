import { isActive, type DockerContainerSummary } from '../contract.ts'

/** The slice of the renderer's API client the Docker UI needs. */
export type DockerApi = {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: unknown): Promise<T>
  on(channel: string, handler: (payload: any, channel: string) => void): () => void
  socketUrl(path: string): string
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Starts the worktree's stopped containers: each compose project with one stopped as a whole, and any other container on its own. */
export async function startStopped(api: Pick<DockerApi, 'get' | 'post'>, worktreeId: string): Promise<void> {
  const stopped = (await api.get<DockerContainerSummary[]>(`/v1/worktrees/${worktreeId}/containers`)).filter((c) => !isActive(c))
  const projects = new Set(stopped.flatMap((c) => (c.composeProject ? [c.composeProject] : [])))
  await Promise.all([
    ...[...projects].map((project) => api.post('/v1/docker/compose/action', { project, action: 'start' })),
    ...stopped.filter((c) => !c.composeProject).map((c) => api.post(`/v1/docker/containers/${encodeURIComponent(c.id)}/action`, { action: 'start' })),
  ])
}
