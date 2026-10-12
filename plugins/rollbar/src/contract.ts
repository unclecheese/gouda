/** A Rollbar error in a list: a `SourceItem`'s summary. Rollbar's fields vary by plan, so most may be missing. */
export type RollbarItemSummary = {
  /** Rollbar's own id for the item, which its API keys on. */
  id: string
  /** The number the project shows it by, as in `#142`. */
  counter: number
  title: string
  /** `debug`, `info`, `warning`, `error` or `critical`. */
  level: string | null
  environment: string | null
  status: string | null
  totalOccurrences: number | null
  firstOccurrenceAt: number | null
  lastOccurrenceAt: number | null
  framework: string | null
}

/** One line of source around a frame. */
export type RollbarCodeLine = { line: number; text: string }

export type RollbarFrame = {
  filename: string
  line: number | null
  column: number | null
  method: string | null
  code: RollbarCodeLine[]
  /** Whether the frame is the project's own code, when the notifier says. */
  inProject: boolean | null
}

/** A frame as one line of a plain-text trace: `  at file:line in method`. */
export const frameLine = (frame: RollbarFrame): string =>
  `  at ${frame.filename}${frame.line == null ? '' : `:${frame.line}`}${frame.method ? ` in ${frame.method}` : ''}`

export type RollbarOccurrenceKind = 'trace' | 'trace-chain' | 'message' | 'crash-report' | 'unknown'

/**
 * One occurrence of an error, cut down to what's safe to keep: no request bodies, headers, cookies,
 * custom data or crash reports, and the person only by username.
 */
export type RollbarOccurrence = {
  id: string
  occurredAt: number | null
  url: string | null
  kind: RollbarOccurrenceKind
  exceptionClass: string | null
  message: string | null
  /** Oldest call first, as Rollbar sends them. */
  frames: RollbarFrame[]
  request: { method: string | null; url: string | null } | null
  context: string | null
  environment: string | null
  codeVersion: string | null
  platform: string | null
  language: string | null
  framework: string | null
  server: { host: string | null; branch: string | null } | null
  person: string | null
  /** Something was cut to fit Gouda's caps. */
  truncated: boolean
}

/** An occurrence in an error's list of them. */
export type RollbarOccurrenceSummary = Pick<
  RollbarOccurrence,
  'id' | 'occurredAt' | 'url' | 'kind' | 'exceptionClass' | 'message' | 'request' | 'environment' | 'codeVersion' | 'person'
>

/** A Rollbar error read in full: a `SourceDetail`'s detail. */
export type RollbarItemDetail = RollbarItemSummary & {
  assignedTo: string | null
  resolvedInVersion: string | null
  /** The newest first. */
  occurrences: RollbarOccurrenceSummary[]
  newest: RollbarOccurrence | null
}
