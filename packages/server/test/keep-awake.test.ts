import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { expect, test } from 'vitest'
import { caffeinate } from '../src/keep-awake.ts'
import { waitFor } from './helpers.ts'

const asserting = (pid: number) => new RegExp(`pid ${pid}\\(caffeinate\\):.*PreventUserIdleSystemSleep`).test(execFileSync('pmset', ['-g', 'assertions'], { encoding: 'utf8' }))

test.runIf(process.platform === 'darwin')('caffeinate holds an idle-sleep assertion until it is killed', async () => {
  const held = caffeinate('caffeinate', ['-i', '-w', String(process.pid)])
  const exited = once(held, 'exit')
  try {
    await waitFor(async () => asserting(held.pid!))
  } finally {
    held.kill()
  }
  await exited
  expect(asserting(held.pid!)).toBe(false)
})
