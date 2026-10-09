/** A failed service request: the HTTP status and the service's error code, e.g. `worktree_missing`. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  /** The rest of the error's body, beside `error` and `message`. */
  readonly details: Record<string, unknown>

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

/** The text to show for a caught error: its message, else `fallback`, else the thrown value itself. */
export const messageOf = (error: unknown, fallback?: string): string => (error instanceof Error ? error.message : (fallback ?? String(error)))
