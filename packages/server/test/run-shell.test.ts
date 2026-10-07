import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { runShell } from '../src/exec.ts'

const cwd = mkdtempSync(join(tmpdir(), 'gouda-shell-'))
const env = { ...process.env, SHELL: '/bin/sh' }

test('stdout and stderr arrive separately, and together in the combined output', async () => {
  const out: string[] = []
  const err: string[] = []
  const result = await runShell('echo one; echo two >&2; exit 3', { cwd, env, onStdout: (text) => out.push(text), onStderr: (text) => err.push(text) })
  expect(result).toMatchObject({ code: 3, stdout: 'one\n', stderr: 'two\n', truncated: false, timedOut: false, aborted: false })
  expect(result.output).toContain('one\n')
  expect(result.output).toContain('two\n')
  expect(out.join('')).toBe('one\n')
  expect(err.join('')).toBe('two\n')
})

test('an abort stops the command and everything it started', async () => {
  const controller = new AbortController()
  const started = Date.now()
  const running = runShell('sleep 30 & wait', { cwd, env, signal: controller.signal })
  setTimeout(() => controller.abort(), 100)
  const result = await running
  expect(result.aborted).toBe(true)
  expect(Date.now() - started).toBeLessThan(10_000)
})

test('an already aborted signal never starts the command', async () => {
  const controller = new AbortController()
  controller.abort()
  const result = await runShell(`touch ${join(cwd, 'never')}`, { cwd, env, signal: controller.signal })
  expect(result.aborted).toBe(true)
  expect(existsSync(join(cwd, 'never'))).toBe(false)
})

test('a timeout stops the command and says so', async () => {
  const result = await runShell('sleep 30', { cwd, env, timeoutMs: 200 })
  expect(result.timedOut).toBe(true)
  expect(result.aborted).toBe(false)
})

test('output past the cap is cut short per stream', async () => {
  const result = await runShell('printf "%0100d" 0; printf ok >&2', { cwd, env, maxOutputBytes: 10 })
  expect(result.stdout).toBe('0'.repeat(10))
  expect(result.stderr).toBe('ok')
  expect(result.truncated).toBe(true)
})

test('the cap never cuts a character in half', async () => {
  const result = await runShell("printf 'aé'", { cwd, env, maxOutputBytes: 2 })
  expect(result.stdout).toBe('a')
  expect(result.truncated).toBe(true)
})

test('a stream that ends mid-character still reaches the callbacks and the output', async () => {
  const out: string[] = []
  const result = await runShell("printf 'ok\\303'", { cwd, env, onStdout: (text) => out.push(text) })
  expect(out.join('')).toBe('ok�')
  expect(result.output).toBe('ok�')
})
