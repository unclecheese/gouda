import type { query as sdkQuery, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { expect, test } from 'vitest'
import { claudeGenerator, claudeUsageReader } from '../src/claude.ts'

test('a question whose signal is already aborted is cancelled without asking Claude', async () => {
  const generate = claudeGenerator({ PATH: '' }, () => '/nowhere/claude')

  await expect(generate({ system: '', prompt: 'Hi', cwd: '/', signal: AbortSignal.abort() })).rejects.toThrow('Cancelled.')
})

/** A stand-in for the SDK's `query` that answers the usage request with `reply`, reading whatever prompt it's given. */
function fakeQuery(reply: () => Promise<unknown>) {
  const seen = { prompts: [] as SDKUserMessage[], streaming: false, promptEnded: false, closed: false, env: {} as Record<string, string | undefined> }
  const query = (({ prompt, options }: Parameters<typeof sdkQuery>[0]) => {
    seen.streaming = typeof prompt !== 'string'
    seen.env = options?.env ?? {}
    if (typeof prompt !== 'string') {
      void (async () => {
        for await (const message of prompt) seen.prompts.push(message)
        seen.promptEnded = true
      })()
    }
    return {
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: reply,
      close: () => void (seen.closed = true),
    }
  }) as unknown as typeof sdkQuery
  return { query, seen }
}

const PLAN = {
  subscription_type: 'max',
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 42, resets_at: '2030-01-01T05:00:00.000Z' },
    seven_day: { utilization: 7, resets_at: '2030-01-07T00:00:00.000Z' },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: null, resets_at: null },
    extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
  },
}

test('usage is read through a streaming query that is closed without sending Claude a message', async () => {
  const { query, seen } = fakeQuery(async () => PLAN)
  const read = claudeUsageReader({ PATH: '', GOUDA_TOKEN: 'secret' }, () => null, query)

  expect(await read(new AbortController().signal)).toEqual({
    available: true,
    windows: [
      { window: 'five_hour', utilization: 42, resetsAt: Date.parse('2030-01-01T05:00:00.000Z') },
      { window: 'seven_day', utilization: 7, resetsAt: Date.parse('2030-01-07T00:00:00.000Z') },
      { window: 'seven_day_sonnet', utilization: null, resetsAt: null },
    ],
  })
  expect(seen.streaming).toBe(true)
  expect(seen.closed).toBe(true)
  await expect.poll(() => seen.promptEnded).toBe(true)
  expect(seen.prompts).toEqual([])
  expect(seen.env.GOUDA_TOKEN).toBeUndefined()
})

test('usage reads as unavailable where plan limits don’t apply', async () => {
  const { query } = fakeQuery(async () => ({ subscription_type: null, rate_limits_available: false, rate_limits: null }))

  expect(await claudeUsageReader({ PATH: '' }, () => null, query)(new AbortController().signal)).toEqual({ available: false })
})

test('a usage reply in a shape Gouda doesn’t know is an error', async () => {
  const { query, seen } = fakeQuery(async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: '42%', resets_at: null } } }))

  await expect(claudeUsageReader({ PATH: '' }, () => null, query)(new AbortController().signal)).rejects.toThrow('shape')
  expect(seen.closed).toBe(true)
})

test('reading usage gives up and closes the query when its signal aborts', async () => {
  const { query, seen } = fakeQuery(() => new Promise(() => {}))
  const controller = new AbortController()
  const reading = claudeUsageReader({ PATH: '' }, () => null, query)(controller.signal)

  controller.abort()

  await expect(reading).rejects.toThrow('Gave up')
  expect(seen.closed).toBe(true)
})
