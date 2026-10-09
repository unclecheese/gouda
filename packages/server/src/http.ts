import type { ContentfulStatusCode } from 'hono/utils/http-status'

export class HttpError extends Error {
  readonly status: ContentfulStatusCode
  readonly code: string
  /** More fields for the response body, beside `error` and `message`. */
  readonly details: Record<string, unknown>

  constructor(status: ContentfulStatusCode, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

export const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found.`)
export const badRequest = (code: string, message: string) => new HttpError(400, code, message)
export const conflict = (code: string, message: string, details?: Record<string, unknown>) => new HttpError(409, code, message, details)
