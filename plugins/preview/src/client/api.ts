/** The slice of the renderer's API client the Preview section of Project settings needs. */
export type PreviewSettingsApi = {
  get<T>(path: string): Promise<T>
  patch<T>(path: string, body: unknown): Promise<T>
}
