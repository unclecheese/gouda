export type KeyValue = { name: string; value: string; enabled: boolean }

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const
export type HttpMethod = (typeof HTTP_METHODS)[number]

export const BODY_MODES = ['none', 'json', 'text', 'form'] as const
export type BodyMode = (typeof BODY_MODES)[number]

export const AUTH_MODES = ['none', 'basic', 'bearer', 'apikey'] as const

export type AuthConfig =
  | { mode: 'none' }
  | { mode: 'basic'; username: string; password: string }
  | { mode: 'bearer'; token: string }
  | { mode: 'apikey'; key: string; value: string; placement: 'header' | 'query' }

/** What a request sends. Variables in it, written `{{NAME}}`, resolve when it's sent. */
export type ApiRequestSpec = {
  method: string
  /** The whole URL, query string included. */
  url: string
  headers: KeyValue[]
  bodyMode: BodyMode
  /** The raw text, or for `form` a JSON array of KeyValue. */
  body: string
  auth: AuthConfig
  /** Values that replace the project's variables for this request only. */
  vars: Record<string, string>
}

/**
 * Where a request is kept: with one worktree, and gone with it, or in the project, where every worktree
 * lists it under its folder.
 */
export type ApiScope = 'worktree' | 'project'

/**
 * A kept request. `worktreeId` is set for one kept with a worktree and null for one in the project.
 * `folder` is a slash path, '' at the top, and only a project request has one. `unreadable` says the
 * saved details couldn't be decrypted, because the service's data key changed, so they read as empty.
 */
export type ApiRequest = ApiRequestSpec & {
  id: string
  projectId: string
  worktreeId: string | null
  folder: string
  name: string
  unreadable?: boolean
  createdAt: number
  updatedAt: number
}

/** What saving a request sends. A project request may have a folder; a worktree one never does. */
export type ApiSaveRequest = ApiRequestSpec & { name: string; folder: string; scope: ApiScope }

/** `GET /v1/worktrees/:id/api/requests`: the worktree's own requests, and the project's. */
export type ApiRequests = { worktree: ApiRequest[]; project: ApiRequest[] }

/** Payload of `api:requests-changed`: a request in the project, or kept with one of its worktrees, was saved or deleted. */
export type ApiRequestsChanged = { projectId: string }

export const VARIABLE_KINDS = ['value', 'secret', 'command'] as const

/**
 * `value` is used as typed, `secret` is the same but never read back, and `command` is a shell command
 * run in the worktree when a request uses it, whose last line of output is the value.
 */
export type ApiVariableKind = (typeof VARIABLE_KINDS)[number]

/** A project variable. A secret's `value` is always '', and `hasValue` says whether one is saved. */
export type ApiVariable = { id: string; name: string; kind: ApiVariableKind; value: string; hasValue: boolean; enabled: boolean; updatedAt: number }

/** What saving a variable sends. A secret sent with a blank value keeps the one saved. */
export type ApiSaveVariable = { name: string; kind: ApiVariableKind; value: string; enabled: boolean }

/** Payload of `api:variables-changed`. */
export type ApiVariablesChanged = { projectId: string }

/** `GET /v1/worktrees/:id/api/builtins`: the variables every request in the worktree has without defining them. */
export type ApiBuiltins = Record<string, string>

/** One line of what a send did. A line with no `group` (an error, the time a failure took) comes after both sides. */
export type TimelineEntry = { label: string; detail: string; group?: 'sent' | 'received' }

/** An HTTP response, whatever its status. */
export type SendSuccess = {
  ok: true
  status: number
  statusText: string
  /** Where the response came from, after any redirects. */
  url: string
  redirected: boolean
  headers: [string, string][]
  bodyBase64: string
  /** Bytes received, at most MAX_RESPONSE_BYTES. */
  size: number
  truncated: boolean
  durationMs: number
  timeline: TimelineEntry[]
}

/** No HTTP response at all: DNS, a refused connection, TLS, the timeout. */
export type SendFailure = {
  ok: false
  error: string
  code: string | null
  detail: string | null
  url: string
  durationMs: number
  timeline: TimelineEntry[]
}

export type SendResult = SendSuccess | SendFailure

export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
export const REQUEST_TIMEOUT_MS = 30_000
export const COMMAND_TIMEOUT_MS = 15_000
export const MAX_NAME = 120
export const MAX_FOLDER = 200
export const MAX_URL = 8_000
export const MAX_BODY = 1024 * 1024
export const MAX_HEADERS = 200
export const MAX_VARIABLE_VALUE = 8_000

export const VARIABLE_NAME = /^[A-Za-z0-9_.-]+$/
