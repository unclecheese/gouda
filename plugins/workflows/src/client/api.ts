/** The slice of the renderer's API client the Workflows UI needs. */
export type WorkflowsApi = {
  get<T>(path: string): Promise<T>
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))
