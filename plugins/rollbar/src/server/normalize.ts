import type { RollbarFrame, RollbarItemDetail, RollbarItemSummary, RollbarOccurrence, RollbarOccurrenceKind, RollbarOccurrenceSummary } from '../contract.ts'

/** How much of what Rollbar sends Gouda keeps. */
export const CAPS = {
  traceChains: 10,
  framesTotal: 200,
  codeLinesPerFrame: 7,
  maxStringBytes: 8 * 1024,
  maxDetailBytes: 192 * 1024,
} as const

/** An item or occurrence as Rollbar sends it. Any field may be missing or of another type. */
export type RollbarRaw = Record<string, unknown>

const LEVELS: Record<number, string> = { 10: 'debug', 20: 'info', 30: 'warning', 40: 'error', 50: 'critical' }

const isRecord = (value: unknown): value is RollbarRaw => typeof value === 'object' && value !== null && !Array.isArray(value)
const recordOf = (value: unknown): RollbarRaw => (isRecord(value) ? value : {})

// eslint-disable-next-line no-control-regex -- C0 controls are what it strips.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

/** Text without control characters other than newlines and tabs, cut to `max` bytes. Null when nothing's left. */
function text(value: unknown, max: number = CAPS.maxStringBytes): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const clean = String(value).replace(CONTROL, '')
  if (!clean) return null
  return Buffer.byteLength(clean) > max ? `${Buffer.from(clean).subarray(0, max).toString().replace(/�$/, '')}…` : clean
}

const numberOf = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

/** Rollbar's timestamps are seconds, but some are milliseconds: anything past 1e12 is. */
function millisOf(value: unknown): number | null {
  const n = numberOf(value)
  if (n == null || n <= 0) return null
  return n > 1e12 ? Math.round(n) : Math.round(n * 1000)
}

export function levelOf(value: unknown): string | null {
  if (typeof value === 'number') return LEVELS[value] ?? String(value)
  return text(value)?.toLowerCase() ?? null
}

export const itemUrl = (id: string) => `https://rollbar.com/item/${encodeURIComponent(id)}/`
const occurrenceUrl = (uuid: string | null) => (uuid ? `https://rollbar.com/occurrence/uuid/?uuid=${encodeURIComponent(uuid)}` : null)

/** A list row, or null for an item without the id and counter that name it. */
export function itemSummary(raw: RollbarRaw): RollbarItemSummary | null {
  const id = text(raw.id)
  const counter = numberOf(raw.counter)
  if (!id || counter == null) return null
  return {
    id,
    counter,
    title: text(raw.title) ?? '(untitled)',
    level: levelOf(raw.level),
    environment: text(raw.environment),
    status: text(raw.status),
    totalOccurrences: numberOf(raw.total_occurrences),
    firstOccurrenceAt: millisOf(raw.first_occurrence_timestamp),
    lastOccurrenceAt: millisOf(raw.last_occurrence_timestamp),
    framework: text(raw.framework),
  }
}

/** A frame with a few lines of code around the one it's on. */
function frameOf(value: unknown): RollbarFrame {
  const raw = recordOf(value)
  const line = numberOf(raw.lineno)
  const around = recordOf(raw.context)
  const pre = Array.isArray(around.pre) ? around.pre : []
  const post = Array.isArray(around.post) ? around.post : []
  const anchor = line ?? pre.length + 1
  const kept = Math.min(pre.length, Math.floor((CAPS.codeLinesPerFrame - 1) / 2))
  const code: RollbarFrame['code'] = []
  pre.slice(pre.length - kept).forEach((source, i) => {
    const clean = text(source)
    if (clean != null) code.push({ line: anchor - (kept - i), text: clean })
  })
  const own = text(raw.code)
  if (own != null) code.push({ line: anchor, text: own })
  for (let i = 0; i < post.length && code.length < CAPS.codeLinesPerFrame; i++) {
    const clean = text(post[i])
    if (clean != null) code.push({ line: anchor + i + 1, text: clean })
  }
  return {
    filename: text(raw.filename) ?? '<unknown>',
    line,
    column: numberOf(raw.colno),
    method: text(raw.method),
    code: code.slice(0, CAPS.codeLinesPerFrame),
    inProject: typeof raw.in_app === 'boolean' ? raw.in_app : null,
  }
}

/**
 * An occurrence cut down to an allowlist, with every string cleaned and capped. Request bodies, headers,
 * cookies, custom data and crash reports are never read, and the person is kept only by username.
 */
export function occurrenceOf(instance: RollbarRaw): RollbarOccurrence {
  const data = recordOf(instance.data)
  const body = recordOf(data.body)
  const chain = Array.isArray(body.trace_chain) && body.trace_chain.length ? body.trace_chain : null
  let truncated = false
  let kind: RollbarOccurrenceKind = 'unknown'
  const traces: unknown[] = []
  if (chain) {
    kind = 'trace-chain'
    truncated = chain.length > CAPS.traceChains
    traces.push(...chain.slice(0, CAPS.traceChains))
  } else if (isRecord(body.trace)) {
    kind = 'trace'
    traces.push(body.trace)
  } else if (isRecord(body.message)) {
    kind = 'message'
  } else if (isRecord(body.crash_report)) {
    kind = 'crash-report'
  }

  const raws: unknown[] = []
  let exception: { class: string | null; message: string | null } = { class: null, message: null }
  for (const trace of traces) {
    const raw = recordOf(trace)
    const thrown = recordOf(raw.exception)
    if (!exception.class && !exception.message) exception = { class: text(thrown.class), message: text(thrown.message) }
    raws.push(...(Array.isArray(raw.frames) ? raw.frames : []))
  }
  // The last frames are nearest where the error was thrown, so a cap cuts from the outer end.
  if (raws.length > CAPS.framesTotal) truncated = true
  const frames = raws.slice(-CAPS.framesTotal).map(frameOf)

  const request = isRecord(data.request) ? data.request : null
  const server = isRecord(data.server) ? data.server : null
  const person = isRecord(data.person) ? data.person : null
  return fitOccurrence({
    id: text(instance.id) ?? '',
    occurredAt: millisOf(instance.timestamp) ?? millisOf(data.timestamp),
    url: occurrenceUrl(text(data.uuid)),
    kind,
    exceptionClass: exception.class,
    message: exception.message ?? (kind === 'message' ? text(recordOf(body.message).body) : null),
    frames,
    request: request && { method: text(request.method), url: withoutQuery(text(request.url)) },
    context: text(data.context),
    environment: text(data.environment),
    codeVersion: text(data.code_version),
    platform: text(data.platform),
    language: text(data.language),
    framework: text(data.framework),
    server: server && { host: text(server.host), branch: text(server.branch) },
    person: person ? text(person.username) : null,
    truncated,
  })
}

export const occurrenceSummary = (occurrence: RollbarOccurrence): RollbarOccurrenceSummary => ({
  id: occurrence.id,
  occurredAt: occurrence.occurredAt,
  url: occurrence.url,
  kind: occurrence.kind,
  exceptionClass: occurrence.exceptionClass,
  message: occurrence.message,
  request: occurrence.request,
  environment: occurrence.environment,
  codeVersion: occurrence.codeVersion,
  person: occurrence.person,
})

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

/** The half of `frames` nearest where the error was thrown. */
const innerHalf = (frames: RollbarFrame[]) => frames.slice(frames.length - Math.floor(frames.length / 2))

/** A URL without its query string or fragment, which can carry tokens, emails and reset links. */
function withoutQuery(url: string | null): string | null {
  return url && url.split(/[?#]/, 1)[0]!
}

/** An occurrence within the detail cap, its frames halved from the outer end until it fits, then its context and message cut. */
export function fitOccurrence(occurrence: RollbarOccurrence): RollbarOccurrence {
  let fitted = occurrence
  while (bytesOf(fitted) > CAPS.maxDetailBytes && fitted.frames.length) {
    fitted = { ...fitted, frames: innerHalf(fitted.frames), truncated: true }
  }
  if (bytesOf(fitted) > CAPS.maxDetailBytes) fitted = { ...fitted, context: null, message: text(fitted.message, 512), truncated: true }
  return fitted
}

/**
 * An error read in full: the item, its occurrences newest first, and the newest one whole. Over the
 * detail cap, the newest occurrence's frames go first, then the oldest occurrences.
 */
export function itemDetail(summary: RollbarItemSummary, raw: RollbarRaw, instances: RollbarRaw[]): RollbarItemDetail {
  const occurrences = instances.map(occurrenceOf).filter((occurrence) => occurrence.id)
  let detail: RollbarItemDetail = {
    ...summary,
    assignedTo: text(raw.assigned_user_id),
    resolvedInVersion: text(raw.resolved_in_version),
    occurrences: occurrences.map(occurrenceSummary),
    newest: occurrences[0] ?? null,
  }
  while (bytesOf(detail) > CAPS.maxDetailBytes) {
    const newest = detail.newest
    if (newest?.frames.length) detail = { ...detail, newest: { ...newest, frames: innerHalf(newest.frames), truncated: true } }
    else if (detail.occurrences.length > 1) detail = { ...detail, occurrences: detail.occurrences.slice(0, Math.ceil(detail.occurrences.length / 2)) }
    else break
  }
  return detail
}
