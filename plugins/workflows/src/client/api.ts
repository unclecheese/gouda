import type { LoadedWorkflow, WorkflowRunDetail, WorkflowValue } from '../contract.ts'

/** The slice of the renderer's API client the Workflows UI needs. */
export type WorkflowsApi = {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: unknown, options?: { signal?: AbortSignal }): Promise<T>
  put<T>(path: string, body: unknown): Promise<T>
  del<T>(path: string): Promise<T>
  on(channel: string, handler: (payload: any, channel: string) => void): () => void
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Starts a run of `workflow` in the worktree with the inputs given. */
export function startRun(api: Pick<WorkflowsApi, 'post'>, worktreeId: string, workflow: LoadedWorkflow, inputs: Record<string, WorkflowValue>): Promise<WorkflowRunDetail> {
  const body = { workflowId: workflow.id, ...(Object.keys(inputs).length ? { inputs } : {}) }
  return api.post<WorkflowRunDetail>(`/v1/worktrees/${encodeURIComponent(worktreeId)}/workflow-runs`, body)
}
