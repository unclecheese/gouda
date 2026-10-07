import { spawn } from 'node:child_process'
import { rgPath } from '@vscode/ripgrep'
import type { FileHits, SearchErrorCode, SearchMatch, SearchOptions, SearchResult } from '../contract/search.ts'

export const MAX_MATCHES = 2000
export const MAX_PREVIEW = 300
export const SEARCH_TIMEOUT_MS = 10_000
const KILL_GRACE_MS = 250
const MAX_STDERR = 64 * 1024

export class SearchFailure extends Error {
  readonly code: SearchErrorCode

  constructor(code: SearchErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

export function ripgrepArgs(query: string, opts: SearchOptions = {}): string[] {
  const args = ['--json', '--no-config']
  if (!opts.regex) args.push('--fixed-strings')
  if (!opts.caseSensitive) args.push('--ignore-case')
  if (opts.wholeWord) args.push('--word-regexp')
  return [...args, '--', query, '.']
}

type RgRecord = {
  type?: string
  data?: { path?: { text?: string }; lines?: { text?: string }; line_number?: number; submatches?: Array<{ start: number; end: number }> }
}

/** ripgrep reports UTF-8 byte offsets; editors and JavaScript count UTF-16 code units. */
const utf16At = (text: string, byteOffset: number) => {
  let bytes = 0
  let units = 0
  for (const char of text) {
    if (bytes >= byteOffset) break
    bytes += Buffer.byteLength(char, 'utf8')
    units += char.length
  }
  return units
}

/** Collects `rg --json` records into one hit per line, up to `MAX_MATCHES` matches. One more match than that marks the result truncated. */
export class RipgrepResults {
  readonly #files: FileHits[] = []
  #current: FileHits | null = null
  #total = 0
  truncated = false

  accept(line: string): void {
    if (!line) return
    let record: RgRecord
    try {
      record = JSON.parse(line) as RgRecord
    } catch {
      throw new SearchFailure('search_failed', 'Ripgrep printed something that is not JSON.')
    }
    if (record.type === 'begin') {
      const path = record.data?.path?.text
      this.#current = path ? { path: path.startsWith('./') ? path.slice(2) : path, hits: [] } : null
    } else if (record.type === 'end') {
      this.#current = null
    } else if (record.type === 'match' && this.#current) {
      const number = record.data?.line_number
      const text = record.data?.lines?.text
      if (number == null || text == null) return
      const content = text.replace(/\r?\n$/, '')
      const matches: SearchMatch[] = []
      for (const { start, end } of record.data?.submatches ?? []) {
        if (this.#total >= MAX_MATCHES) {
          this.truncated = true
          break
        }
        matches.push({ col: utf16At(content, start) + 1, endCol: utf16At(content, end) + 1 })
        this.#total++
      }
      if (!matches.length) return
      if (!this.#current.hits.length) this.#files.push(this.#current)
      this.#current.hits.push({ line: number, matches, preview: content.slice(0, MAX_PREVIEW) })
    }
  }

  result(): SearchResult {
    return { files: this.#files, truncated: this.truncated }
  }
}

/**
 * Runs ripgrep in `cwd` and collects its matches. A timeout or an abort stops it with SIGTERM, then
 * SIGKILL if it hasn't gone after 250ms, and settles only once the process has exited.
 */
export function runRipgrep(cwd: string, args: string[], options: { signal?: AbortSignal; executable?: string; timeoutMs?: number } = {}): Promise<SearchResult> {
  if (options.signal?.aborted) return Promise.reject(new SearchFailure('cancelled', 'The search was cancelled.'))
  return new Promise((resolve, reject) => {
    const results = new RipgrepResults()
    const child = spawn(options.executable ?? rgPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let failure: SearchFailure | undefined
    let stopping = false
    let killer: ReturnType<typeof setTimeout> | undefined
    let partial: Buffer[] = []
    let stderr = ''

    const stop = (reason?: SearchFailure) => {
      if (stopping) return
      stopping = true
      failure = reason
      partial = []
      child.kill('SIGTERM')
      killer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS)
    }
    const abort = () => stop(new SearchFailure('cancelled', 'The search was cancelled.'))
    const timer = setTimeout(() => stop(new SearchFailure('timeout', 'The search took too long. Narrow it and try again.')), options.timeoutMs ?? SEARCH_TIMEOUT_MS)
    options.signal?.addEventListener('abort', abort, { once: true })

    const accept = (line: string) => {
      try {
        results.accept(line)
      } catch (error) {
        return stop(error as SearchFailure)
      }
      if (results.truncated) stop()
    }
    child.stdout.on('data', (chunk: Buffer) => {
      let start = 0
      while (!stopping) {
        const end = chunk.indexOf(10, start)
        if (end < 0) {
          if (start < chunk.length) partial.push(chunk.subarray(start))
          break
        }
        accept(Buffer.concat([...partial, chunk.subarray(start, end)]).toString('utf8'))
        partial = []
        start = end + 1
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR) stderr += chunk.toString('utf8')
    })
    child.on('error', () => {
      failure ??= new SearchFailure('search_failed', "Couldn't start ripgrep.")
      stopping = true
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      clearTimeout(killer)
      options.signal?.removeEventListener('abort', abort)
      if (!stopping && partial.length) accept(Buffer.concat(partial).toString('utf8'))
      if (failure) reject(failure)
      else if (results.truncated || code === 0 || code === 1) resolve(results.result())
      else if (code === 2 && stderr.includes('regex parse error')) reject(new SearchFailure('invalid_query', stderr.trim()))
      // ripgrep exits 2 when some files couldn't be read, after searching the rest.
      else if (code === 2) resolve(results.result())
      else reject(new SearchFailure('search_failed', stderr.trim() || `Ripgrep exited with ${code ?? signal}.`))
    })
  })
}
