import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { runShell } from '@gouda/server/exec.ts'
import type { ProcessRegistry } from '@gouda/server/processes.ts'
import { COMMAND_TIMEOUT_MS, MAX_RESPONSE_BYTES, REQUEST_TIMEOUT_MS, type ApiBuiltins, type ApiRequestSpec, type SendFailure, type SendResult, type TimelineEntry } from '../contract.ts'
import { applyAuth, defaultContentType, formatSize, interpolateSpec, joinUrl, referencedNames, serializeBody, splitUrl, unresolvedNames } from '../model.ts'
import type { ApiStore } from './store.ts'

/** A request that can't be sent as written: a bad URL, a variable that won't resolve. Its message names the field, never a resolved value. */
export class SendError extends Error {}

const COMMAND_MAX_OUTPUT = 1 << 20

export type SendServices = {
  store: ApiStore
  env: NodeJS.ProcessEnv
  processes: ProcessRegistry
  /** The URL of the worktree's dev server while it runs. */
  devServerUrl?(worktreeId: string): string | null
}

/** What `{{worktree}}` and the rest resolve to in a worktree, with no setup. */
export function builtins(worktree: Worktree, project: Project, devServerUrl?: string | null): ApiBuiltins {
  return {
    worktree: worktree.path,
    worktreeId: worktree.id,
    branch: worktree.branch,
    project: project.name,
    projectId: project.id,
    ...(project.githubRepo ? { repo: project.githubRepo } : {}),
    ...(devServerUrl ? { devServer: devServerUrl.replace(/\/+$/, '') } : {}),
  }
}

// CLIs colour their output even into a pipe.
// oxlint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[A-Za-z]|\(B)/g
const lastLine = (stdout: string): string | null => stdout.replace(ANSI, '').split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? null

type Resolved = { values: Record<string, string>; sensitive: string[] }

/**
 * Every variable the request uses, in one lookup: the worktree's builtins, then the project's variables,
 * then the request's own overrides. Only names the request refers to resolve, and an overridden one
 * isn't looked up, so a command variable runs only when its value is really needed.
 */
async function resolve(services: SendServices, worktree: Worktree, project: Project, spec: ApiRequestSpec, signal: AbortSignal): Promise<Resolved> {
  const values = builtins(worktree, project, services.devServerUrl?.(worktree.id))
  const wanted = new Set([...referencedNames(spec)].filter((name) => !(name in spec.vars)))
  const rows = await services.store.openVariables(project.id, wanted)
  const sensitive: string[] = []
  for (const row of rows) {
    if (row.value === null) throw new SendError(`The variable ${row.name} couldn't be decrypted. Enter its value again under Variables.`)
    if (row.kind === 'value') values[row.name] = row.value
    if (row.kind === 'secret') {
      values[row.name] = row.value
      sensitive.push(row.value)
    }
  }
  const commands = rows.filter((row) => row.kind === 'command')
  const group = new AbortController()
  const stop = () => group.abort()
  signal.addEventListener('abort', stop, { once: true })
  try {
    // Concurrently, each under its own timeout, so the group takes as long as the slowest.
    const outputs = await Promise.all(commands.map(async (row) => {
      const result = await runShell(row.value!, { cwd: worktree.path, env: services.env, timeoutMs: COMMAND_TIMEOUT_MS, maxOutputBytes: COMMAND_MAX_OUTPUT, signal: group.signal, processes: services.processes })
      signal.throwIfAborted()
      // What a command printed on stderr can hold the very secret it was fetching, so a failure says only how it failed.
      if (result.aborted) throw new SendError(`The variable ${row.name}'s command was stopped.`)
      if (result.timedOut) throw new SendError(`The variable ${row.name}'s command took longer than ${COMMAND_TIMEOUT_MS / 1000} seconds.`)
      if (result.truncated) throw new SendError(`The variable ${row.name}'s command printed more than 1 MB.`)
      if (result.code !== 0) throw new SendError(`The variable ${row.name}'s command exited with ${result.code}.`)
      const line = lastLine(result.stdout)
      if (line === null) throw new SendError(`The variable ${row.name}'s command printed nothing.`)
      return [row.name, line] as const
    }))
    for (const [name, value] of outputs) {
      values[name] = value
      sensitive.push(value)
    }
  } finally {
    group.abort()
    signal.removeEventListener('abort', stop)
  }
  Object.assign(values, spec.vars)
  return { values, sensitive }
}

/** The exact request to put on the wire, from a spec and its resolved variables. */
export function buildRequest(spec: ApiRequestSpec, vars: Record<string, string>): { target: URL; headers: Headers; body: string | undefined } {
  const missing = unresolvedNames(spec, vars)
  if (missing.length) {
    const names = missing.map((n) => `{{${n}}}`).join(', ')
    throw new SendError(`${names} ${missing.length === 1 ? "isn't a variable" : "aren't variables"} in this project. Add ${missing.length === 1 ? 'it' : 'them'} under Variables.`)
  }
  const filled = interpolateSpec(spec, vars)
  const auth = applyAuth(filled.auth)
  const { base, params } = splitUrl(filled.url.trim())
  let target: URL
  try {
    target = new URL(joinUrl(base, [...params, ...auth.queryParams]))
  } catch {
    throw new SendError('That isn’t a valid URL. Check it, and the variables in it.')
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new SendError('Only http and https URLs can be sent.')
  const headers = new Headers()
  try {
    for (const h of [...filled.headers, ...auth.headers]) if (h.enabled && h.name) headers.append(h.name, h.value)
  } catch {
    throw new SendError('A header has a name or value with characters a header can’t carry.')
  }
  const body = serializeBody(filled.bodyMode, filled.body)
  const type = defaultContentType(filled.bodyMode)
  if (body !== undefined && type && !headers.has('content-type')) headers.set('content-type', type)
  return { target, headers, body }
}

const asRecord = (value: unknown): Record<string, unknown> | null => ((typeof value === 'object' && value !== null) || typeof value === 'function' ? (value as Record<string, unknown>) : null)
const field = (value: unknown, name: string): string | null => {
  const record = asRecord(value)
  return record && typeof record[name] === 'string' ? (record[name] as string) : null
}

// Node's fetch wraps the system error in `cause`, and a dual-stack failure lists several in `errors`.
function errorChain(value: unknown): unknown[] {
  const pending = [value]
  const seen = new Set<unknown>()
  while (pending.length) {
    const current = pending.shift()
    if (current == null || seen.has(current)) continue
    seen.add(current)
    const record = asRecord(current)
    if (record?.cause != null) pending.push(record.cause)
    if (Array.isArray(record?.errors)) pending.push(...record.errors)
  }
  return [...seen]
}

/** Why no response came, in words, with the system's code and message when they add something. */
export function describeFailure(error: unknown, target: URL): Pick<SendFailure, 'error' | 'code' | 'detail'> {
  const chain = errorChain(error)
  const code = chain.map((e) => field(e, 'code')).find(Boolean) ?? null
  const detail = chain.map((e) => field(e, 'message')).find((m) => m && m !== 'fetch failed') ?? null
  const say = (message: string) => ({ error: message, code, detail })
  if (chain.some((e) => field(e, 'name') === 'TimeoutError') || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return say(`${target.host} didn’t answer within ${REQUEST_TIMEOUT_MS / 1000} seconds.`)
  }
  if (code === 'ECONNREFUSED') return say(`${target.host} refused the connection. Is the server running, and on that port?`)
  if (code === 'ENOTFOUND') return say(`Couldn’t find ${target.hostname}. Check the host name.`)
  if (code === 'EAI_AGAIN') return say(`Looking up ${target.hostname} didn’t finish. Try again.`)
  if (code === 'ECONNRESET') return say(`${target.host} reset the connection before answering.`)
  if (code && /CERT|SELF_SIGNED|TLS|SSL|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(code)) return say(`${target.host}’s TLS certificate didn’t check out.`)
  if (detail === 'bad port') return say(`Port ${target.port} is one fetch refuses to connect to, as browsers do. Use another port.`)
  return { error: detail ?? `The request to ${target.host} failed before a response came.`, code, detail: null }
}

/** Reads at most MAX_RESPONSE_BYTES of the body, a chunk at a time, so an endless response can't fill memory. */
async function readCapped(res: Response, signal: AbortSignal): Promise<{ bytes: Buffer; truncated: boolean }> {
  if (!res.body) return { bytes: Buffer.alloc(0), truncated: false }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (total + value.byteLength > MAX_RESPONSE_BYTES) {
        chunks.push(value.subarray(0, MAX_RESPONSE_BYTES - total))
        total = MAX_RESPONSE_BYTES
        truncated = true
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return { bytes: Buffer.concat(chunks, total), truncated }
}

// Shown in the tool and pasted into bug reports, so a credential header shows only its scheme.
const SENSITIVE_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'x-api-key'])
const MASK = '••••••'

/** `text` with every secret and command output in it masked, as written and in the encodings a URL or form gives it. */
export function redact(text: string, sensitive: readonly string[]): string {
  let out = text
  for (const value of [...sensitive].sort((a, b) => b.length - a.length)) {
    const forms = [value, encodeURIComponent(value), new URLSearchParams({ v: value }).toString().slice(2)]
    for (const form of new Set([...forms, ...forms.map((f) => f.toLowerCase())])) if (form) out = out.split(form).join(MASK)
  }
  return out
}

function sentLines(method: string, url: string, headers: Headers, sensitive: string[]): TimelineEntry[] {
  const out: TimelineEntry[] = [{ label: 'Request', detail: `${method} ${redact(url, sensitive)}`, group: 'sent' }]
  for (const [name, value] of headers.entries()) {
    const shown = SENSITIVE_HEADERS.has(name) ? (value.includes(' ') ? `${value.split(' ')[0]} ${MASK}` : MASK) : redact(value, sensitive)
    out.push({ label: name, detail: shown, group: 'sent' })
  }
  return out
}

/**
 * Resolves the request's variables in the worktree, then sends it from the service, following
 * redirects, under one deadline for all of it and a cap on what it reads back. A 4xx or 5xx is a
 * response like any other; only no response at all is a failure. Throws SendError for a request that
 * can't be sent as written.
 */
export async function send(services: SendServices, worktree: Worktree, project: Project, spec: ApiRequestSpec, caller: AbortSignal = new AbortController().signal): Promise<SendResult> {
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const signal = AbortSignal.any([caller, deadline])
  let resolved: Resolved
  try {
    resolved = await resolve(services, worktree, project, spec, signal)
  } catch (error) {
    if (deadline.aborted && !caller.aborted) throw new SendError(`Resolving the variables took longer than ${REQUEST_TIMEOUT_MS / 1000} seconds.`)
    throw error
  }
  const { target, headers, body } = buildRequest(spec, resolved.values)
  const { sensitive } = resolved
  const method = spec.method.toUpperCase()
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  let res: Response
  try {
    res = await fetch(target, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : body, redirect: 'follow', signal })
  } catch (error) {
    caller.throwIfAborted()
    const described = describeFailure(error, target)
    const failure = { error: redact(described.error, sensitive), code: described.code, detail: described.detail ? redact(described.detail, sensitive) : null }
    const durationMs = elapsed()
    const timeline = sentLines(method, target.href, headers, sensitive)
    timeline.push({ label: 'Error', detail: `${failure.error}${failure.code ? ` [${failure.code}]` : ''}` })
    if (failure.detail && failure.detail !== failure.error) timeline.push({ label: 'Detail', detail: failure.detail })
    timeline.push({ label: 'Time', detail: `Failed after ${durationMs} ms with no response` })
    return { ok: false, ...failure, url: redact(target.href, sensitive), durationMs, timeline }
  }
  let read: { bytes: Buffer; truncated: boolean }
  try {
    read = await readCapped(res, signal)
  } catch (error) {
    caller.throwIfAborted()
    if (!deadline.aborted) throw error
    const durationMs = elapsed()
    return { ok: false, error: `${target.host} started answering but didn’t finish within ${REQUEST_TIMEOUT_MS / 1000} seconds.`, code: null, detail: null, url: redact(target.href, sensitive), durationMs, timeline: sentLines(method, target.href, headers, sensitive) }
  }
  const durationMs = elapsed()
  const finalUrl = res.url || target.href
  const timeline = sentLines(method, target.href, headers, sensitive)
  const received = (label: string, detail: string) => timeline.push({ label, detail, group: 'received' })
  if (res.redirected && finalUrl !== target.href) received('Redirected to', redact(finalUrl, sensitive))
  received('Status', `${res.status} ${res.statusText}`)
  for (const [name, value] of res.headers.entries()) received(name, value)
  received('Size and time', `${formatSize(read.bytes.length)} in ${durationMs} ms${read.truncated ? ', cut off at 5 MB' : ''}`)
  return {
    ok: true,
    status: res.status,
    statusText: res.statusText,
    url: redact(finalUrl, sensitive),
    redirected: res.redirected,
    headers: [...res.headers.entries()],
    bodyBase64: read.bytes.toString('base64'),
    size: read.bytes.length,
    truncated: read.truncated,
    durationMs,
    timeline,
  }
}
