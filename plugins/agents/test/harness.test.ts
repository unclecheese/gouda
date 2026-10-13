import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { claudeLaunch } from '../src/server/harness.ts'

const withClaude = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'gouda-claude-'))
  writeFileSync(join(dir, 'claude'), '#!/bin/sh\n')
  chmodSync(join(dir, 'claude'), 0o755)
  return dir
}

test('Claude waits on Gouda’s tools as long as on any tool call, rather than giving up on HTTP after a minute', () => {
  const dir = withClaude()

  expect(claudeLaunch({ PATH: dir }, null).env).toEqual({ CLAUDE_CODE_EXECUTABLE: join(dir, 'claude'), MCP_TOOL_TIMEOUT: '100000000' })
})

test('a MCP_TOOL_TIMEOUT the user set is left to reach Claude as it is', () => {
  const dir = withClaude()

  expect(claudeLaunch({ PATH: dir, MCP_TOOL_TIMEOUT: '5000' }, null).env).toEqual({ CLAUDE_CODE_EXECUTABLE: join(dir, 'claude') })
})
