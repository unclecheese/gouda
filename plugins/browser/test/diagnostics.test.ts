import { expect, test } from 'vitest'
import { BrowserDiagnostics } from '../src/server/diagnostics.ts'

test('an entry is truncated by UTF-8 bytes without splitting a code point', () => {
  const diagnostics = new BrowserDiagnostics({ entries: 3, entryBytes: 29, totalBytes: 60 })
  diagnostics.append('error', '🙂漢'.repeat(10))
  const [line] = diagnostics.lines()
  expect(Buffer.byteLength(line!)).toBeLessThanOrEqual(29)
  expect(line).toContain('[truncated]')
  expect(line).not.toContain('�')
  expect(line).toContain('🙂')
})

test('console output, page errors and failed requests share the count and byte ceilings', () => {
  const diagnostics = new BrowserDiagnostics({ entries: 2, entryBytes: 40, totalBytes: 35 })
  diagnostics.append('error', 'first-error')
  diagnostics.append('log', 'second-log')
  diagnostics.append('error', 'third-error')
  expect(diagnostics.lines()).toEqual(['[log] second-log', '[error] third-error'])
  expect(diagnostics.lines().reduce((bytes, line) => bytes + Buffer.byteLength(line), 0)).toBeLessThanOrEqual(35)
  diagnostics.append('warn', 'last-message-is-long-enough-to-truncate')
  expect(diagnostics.lines()).toEqual(['[warn] last-message-… [truncated]'])
})

test('the default budget keeps 200 entries of at most 8 KiB, within 256 KiB', () => {
  const diagnostics = new BrowserDiagnostics()
  for (let i = 0; i < 250; i++) diagnostics.append('log', `line ${i}`)
  expect(diagnostics.lines()).toHaveLength(200)
  expect(diagnostics.lines()[0]).toBe('[log] line 50')
  diagnostics.append('error', 'x'.repeat(20_000))
  expect(Buffer.byteLength(diagnostics.lines().at(-1)!)).toBeLessThanOrEqual(8 * 1024)
  for (let i = 0; i < 100; i++) diagnostics.append('error', 'y'.repeat(8_000))
  expect(diagnostics.lines().reduce((bytes, line) => bytes + Buffer.byteLength(line), 0)).toBeLessThanOrEqual(256 * 1024)
})

test('kinds are bounded, lines can be filtered by kind, and what comes back is a copy', () => {
  const diagnostics = new BrowserDiagnostics({ entries: 3, entryBytes: 24, totalBytes: 72 })
  diagnostics.append('kind'.repeat(20), 'message')
  expect(Buffer.byteLength(diagnostics.lines()[0]!)).toBeLessThanOrEqual(24)
  expect(diagnostics.lines()[0]).toContain('[truncated]')
  diagnostics.append('log', 'hello')
  diagnostics.append('error', 'boom')
  expect(diagnostics.lines((kind) => kind === 'error')).toEqual(['[error] boom'])
  const lines = diagnostics.lines()
  lines.push('not kept')
  expect(diagnostics.lines()).toHaveLength(3)
})
