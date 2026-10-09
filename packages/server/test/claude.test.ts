import { expect, test } from 'vitest'
import { claudeGenerator } from '../src/claude.ts'

test('a question whose signal is already aborted is cancelled without asking Claude', async () => {
  const generate = claudeGenerator({ PATH: '' }, () => '/nowhere/claude')

  await expect(generate({ system: '', prompt: 'Hi', cwd: '/', signal: AbortSignal.abort() })).rejects.toThrow('Cancelled.')
})
