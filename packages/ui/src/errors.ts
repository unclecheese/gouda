/** A failed service request: the HTTP status and the service's error code, e.g. `worktree_missing`. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** The text to show for a caught error: its message, or the thrown value itself. */
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
