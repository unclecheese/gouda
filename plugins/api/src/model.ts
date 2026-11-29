import type { ApiRequestSpec, AuthConfig, BodyMode, KeyValue } from './contract.ts'

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g

/** `input` with each `{{NAME}}` that `vars` has replaced by its value. Unknown names are left as written. */
export const interpolate = (input: string, vars: Record<string, string>): string =>
  input.replace(PLACEHOLDER, (match, name: string) => vars[name] ?? match)

/** The variable names `input` refers to, in order, repeats included. */
export const placeholders = (input: string): string[] => [...input.matchAll(PLACEHOLDER)].map((m) => m[1]!)

/** The fields of a request a variable can appear in, each interpolated on its own. The body only when there is one. */
function fields(spec: ApiRequestSpec, withBody: boolean): string[] {
  const out = [spec.url]
  for (const header of spec.headers) if (header.enabled && header.name) out.push(header.name, header.value)
  if (withBody && spec.bodyMode !== 'none') out.push(spec.body)
  switch (spec.auth.mode) {
    case 'basic':
      out.push(spec.auth.username, spec.auth.password)
      break
    case 'bearer':
      out.push(spec.auth.token)
      break
    case 'apikey':
      out.push(spec.auth.key, spec.auth.value)
      break
    case 'none':
      break
  }
  return out
}

/** Every variable a request refers to, anywhere. Only these resolve, so a command variable nothing uses never runs. */
export const referencedNames = (spec: ApiRequestSpec): Set<string> => new Set(fields(spec, true).flatMap(placeholders))

/**
 * Names a request needs but nothing defines. The body is left out: a body can carry its own `{{…}}`
 * for the server to read, but a URL, header or credential with one left in is never what was meant.
 */
export const unresolvedNames = (spec: ApiRequestSpec, vars: Record<string, string>): string[] =>
  [...new Set(fields(spec, false).flatMap(placeholders))].filter((name) => !(name in vars))

/** Each field of the request interpolated on its own, so a value can't add a header or end a body early. */
export function interpolateSpec(spec: ApiRequestSpec, vars: Record<string, string>): ApiRequestSpec {
  const i = (s: string) => interpolate(s, vars)
  return {
    ...spec,
    url: i(spec.url),
    headers: spec.headers.map((h) => ({ ...h, name: i(h.name), value: i(h.value) })),
    body: spec.bodyMode === 'form' ? JSON.stringify(parseFormBody(spec.body).map((f) => ({ ...f, name: i(f.name), value: i(f.value) }))) : i(spec.body),
    auth: interpolateAuth(spec.auth, i),
  }
}

function interpolateAuth(auth: AuthConfig, i: (s: string) => string): AuthConfig {
  switch (auth.mode) {
    case 'basic':
      return { mode: 'basic', username: i(auth.username), password: i(auth.password) }
    case 'bearer':
      return { mode: 'bearer', token: i(auth.token) }
    case 'apikey':
      return { mode: 'apikey', key: i(auth.key), value: i(auth.value), placement: auth.placement }
    case 'none':
      return auth
  }
}

// btoa takes Latin-1 only, so encode as UTF-8 first. This runs in the renderer too, where there's no Buffer.
const base64Utf8 = (s: string): string => {
  let binary = ''
  for (const byte of new TextEncoder().encode(s)) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/** The headers and query parameters an auth config adds to a request. */
export function applyAuth(auth: AuthConfig): { headers: KeyValue[]; queryParams: KeyValue[] } {
  switch (auth.mode) {
    case 'basic':
      return { headers: [{ name: 'Authorization', value: `Basic ${base64Utf8(`${auth.username}:${auth.password}`)}`, enabled: true }], queryParams: [] }
    case 'bearer':
      return { headers: [{ name: 'Authorization', value: `Bearer ${auth.token}`, enabled: true }], queryParams: [] }
    case 'apikey': {
      const pair = { name: auth.key, value: auth.value, enabled: true }
      return auth.placement === 'query' ? { headers: [], queryParams: [pair] } : { headers: [pair], queryParams: [] }
    }
    case 'none':
      return { headers: [], queryParams: [] }
  }
}

/** A fresh auth config for `mode`. Nothing carries over from another mode: a token is not a password. */
export function emptyAuth(mode: AuthConfig['mode']): AuthConfig {
  switch (mode) {
    case 'basic':
      return { mode: 'basic', username: '', password: '' }
    case 'bearer':
      return { mode: 'bearer', token: '' }
    case 'apikey':
      return { mode: 'apikey', key: '', value: '', placement: 'header' }
    case 'none':
      return { mode: 'none' }
  }
}

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '))
  } catch {
    return s
  }
}

/**
 * The URL before its `?`, and its query parameters. Split by hand rather than with `URL`, which would
 * percent-encode a `{{variable}}`'s braces.
 */
export function splitUrl(url: string): { base: string; params: KeyValue[] } {
  const at = url.indexOf('?')
  if (at < 0) return { base: url, params: [] }
  const params = url.slice(at + 1).split('&').filter(Boolean).map((pair) => {
    const eq = pair.indexOf('=')
    return { name: decode(eq < 0 ? pair : pair.slice(0, eq)), value: eq < 0 ? '' : decode(pair.slice(eq + 1)), enabled: true }
  })
  return { base: url.slice(0, at), params }
}

/** `base` with the enabled, named parameters as its query string. A `{{variable}}` stays unencoded. */
export function joinUrl(base: string, params: KeyValue[]): string {
  const active = params.filter((p) => p.enabled && p.name)
  if (!active.length) return base
  const enc = (s: string) => s.split(/(\{\{[^}]*\}\})/).map((part) => (part.startsWith('{{') ? part : encodeURIComponent(part))).join('')
  return `${base}?${active.map((p) => `${enc(p.name)}=${enc(p.value)}`).join('&')}`
}

export function parseFormBody(body: string): KeyValue[] {
  try {
    const parsed: unknown = JSON.parse(body || '[]')
    return Array.isArray(parsed) ? (parsed as KeyValue[]) : []
  } catch {
    return []
  }
}

/** The body as it goes on the wire, or undefined when there's none. */
export function serializeBody(mode: BodyMode, body: string): string | undefined {
  if (mode === 'none' || !body) return undefined
  if (mode !== 'form') return body
  return parseFormBody(body).filter((p) => p.enabled && p.name).map((p) => `${encodeURIComponent(p.name)}=${encodeURIComponent(p.value)}`).join('&')
}

/** The Content-Type a body mode implies, which an explicit header overrides. */
export const defaultContentType = (mode: BodyMode): string | null =>
  ({ json: 'application/json', text: 'text/plain', form: 'application/x-www-form-urlencoded', none: null })[mode]

/** A byte count as people read it: "6.6 KB". */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

const shellQuote = (s: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

/** The request as a curl command, variables left as written. */
export function toCurl(spec: Pick<ApiRequestSpec, 'method' | 'url' | 'headers' | 'bodyMode' | 'body' | 'auth'>): string {
  const auth = applyAuth(spec.auth)
  const url = auth.queryParams.length ? (({ base, params }) => joinUrl(base, [...params, ...auth.queryParams]))(splitUrl(spec.url)) : spec.url
  const parts = [`curl -X ${spec.method} ${shellQuote(url)}`]
  const headers = [...spec.headers, ...auth.headers].filter((h) => h.enabled && h.name)
  for (const h of headers) parts.push(`-H ${shellQuote(`${h.name}: ${h.value}`)}`)
  const body = serializeBody(spec.bodyMode, spec.body)
  if (body !== undefined) {
    const type = defaultContentType(spec.bodyMode)
    if (type && !headers.some((h) => h.name.toLowerCase() === 'content-type')) parts.push(`-H ${shellQuote(`Content-Type: ${type}`)}`)
    parts.push(`--data-raw ${shellQuote(body)}`)
  }
  return parts.join(' \\\n  ')
}

// Flags that take a value. Any other flag is skipped; one of these is skipped with its value when it isn't handled below.
const VALUE_FLAGS = new Set([
  '-X', '--request', '-H', '--header', '-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode', '-u', '--user', '--url',
  '-A', '--user-agent', '-b', '--cookie', '-e', '--referer', '-o', '--output', '-m', '--max-time', '--connect-timeout', '-x', '--proxy', '-w', '--write-out',
])

const DATA_FLAGS = new Set(['-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode'])

export type ParsedCurl = Pick<ApiRequestSpec, 'method' | 'url' | 'headers' | 'bodyMode' | 'body' | 'auth'>

/** Whether text looks like a curl command someone pasted. */
export const looksLikeCurl = (text: string): boolean => /^\s*curl\s/i.test(text)

/**
 * A pasted curl command as a request, or null when it isn't one or has no URL. It reads the command's
 * words and never runs it: `$(…)` stays the text it is.
 */
export function fromCurl(input: string): ParsedCurl | null {
  const tokens = tokenizeShell(input.replace(/\\\r?\n/g, ' '))
  if (!tokens.length || !/^curl$/i.test(tokens[0]!)) return null
  let method = ''
  let url = ''
  let body = ''
  let head = false
  const headers: KeyValue[] = []
  let auth: AuthConfig = { mode: 'none' }
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!
    if (!token.startsWith('-') || token === '-') {
      if (!url) url = token
      continue
    }
    if (token === '-I' || token === '--head') {
      head = true
      continue
    }
    const eq = token.indexOf('=')
    const long = token.startsWith('--') && eq > 2
    const flag = long ? token.slice(0, eq) : token
    if (!VALUE_FLAGS.has(flag)) continue
    const value = long ? token.slice(eq + 1) : tokens[++i] ?? ''
    if (DATA_FLAGS.has(flag)) {
      body = body ? `${body}&${value}` : value
      continue
    }
    switch (flag) {
      case '-X':
      case '--request':
        method = value.toUpperCase()
        break
      case '--url':
        url = value
        break
      case '-H':
      case '--header': {
        const colon = value.indexOf(':')
        if (colon > 0) headers.push({ name: value.slice(0, colon).trim(), value: value.slice(colon + 1).trim(), enabled: true })
        break
      }
      case '-A':
      case '--user-agent':
        headers.push({ name: 'User-Agent', value, enabled: true })
        break
      case '-b':
      case '--cookie':
        headers.push({ name: 'Cookie', value, enabled: true })
        break
      case '-e':
      case '--referer':
        headers.push({ name: 'Referer', value, enabled: true })
        break
      case '-u':
      case '--user': {
        const colon = value.indexOf(':')
        auth = { mode: 'basic', username: colon < 0 ? value : value.slice(0, colon), password: colon < 0 ? '' : value.slice(colon + 1) }
        break
      }
    }
  }
  if (!url) return null
  const contentType = headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? ''
  // Plain `-d a=1` is a form post to curl, which sends it as one when no header says otherwise.
  const formLike = !contentType && /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(body)
  const bodyMode: BodyMode = !body ? 'none' : contentType.includes('form-urlencoded') || formLike ? 'form' : contentType.includes('json') || looksLikeJson(body) ? 'json' : 'text'
  return {
    method: method || (head ? 'HEAD' : body ? 'POST' : 'GET'),
    url,
    headers,
    bodyMode,
    body: bodyMode === 'form' ? JSON.stringify(splitUrl(`?${body}`).params) : body,
    auth,
  }
}

const looksLikeJson = (s: string): boolean => {
  const t = s.trim()
  if (!t.startsWith('{') && !t.startsWith('[')) return false
  try {
    JSON.parse(t)
    return true
  } catch {
    return false
  }
}

/**
 * A command line's words, as a POSIX shell would split them: single quotes are literal, double quotes
 * honour backslash escapes, a bare backslash escapes the next character. It splits; it doesn't expand.
 */
export function tokenizeShell(input: string): string[] {
  const out: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let started = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
    } else if (quote === '"') {
      if (ch === '"') quote = null
      else if (ch === '\\' && i + 1 < input.length) current += input[++i]
      else current += ch
    } else if (ch === "'" || ch === '"') {
      quote = ch
      started = true
    } else if (ch === '\\' && i + 1 < input.length) {
      current += input[++i]
      started = true
    } else if (/\s/.test(ch)) {
      if (started) out.push(current)
      current = ''
      started = false
    } else {
      current += ch
      started = true
    }
  }
  if (started) out.push(current)
  return out
}

/** Requests grouped by folder, the top level first, then folders and names in alphabetical order. */
export function groupByFolder<T extends { folder: string; name: string }>(requests: readonly T[]): { folder: string; requests: T[] }[] {
  const byFolder = new Map<string, T[]>()
  for (const r of requests) byFolder.set(r.folder, [...(byFolder.get(r.folder) ?? []), r])
  return [...byFolder.entries()]
    .sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)))
    .map(([folder, list]) => ({ folder, requests: list.sort((a, b) => a.name.localeCompare(b.name)) }))
}
