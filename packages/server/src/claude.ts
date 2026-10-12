import type { query as sdkQuery, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { roundCost, type Usage } from '@gouda/protocol/domain.ts'
import { findOnPath, scrubbedEnv } from './child-env.ts'

/** One question for Claude: the system prompt, the question, the folder to run in, and a signal that cancels it. */
export type ClaudeRequest = { system: string; prompt: string; cwd: string; signal?: AbortSignal }

/** Claude's answer as text, and what it spent. */
export type ClaudeReply = { text: string; usage: Usage }

/** Asks Claude one question. Tests inject one that answers from a script. */
export type ClaudeGenerator = (request: ClaudeRequest) => Promise<ClaudeReply>

const ANSWER_TIMEOUT_MS = 120_000

/** The Claude CLI at the configured `claudePath`, else `claude` on the PATH, else null for the SDK's own. */
function claudeExecutable(env: NodeJS.ProcessEnv, claudePath: () => string | null): string | null {
  const configured = claudePath()
  const executable = findOnPath(configured || 'claude', env)
  if (configured && !executable) throw new Error(`The Claude CLI at ${configured} wasn't found. Check the path in Settings.`)
  return executable
}

/**
 * A one-shot Claude call through the Agent SDK, with no tools, no settings and no saved session. It
 * runs the CLI at the configured `claudePath`, else `claude` on the PATH, else the SDK's own, so it
 * uses the user's Claude login.
 */
export function claudeGenerator(env: NodeJS.ProcessEnv, claudePath: () => string | null): ClaudeGenerator {
  return async ({ system, prompt, cwd, signal }) => {
    if (signal?.aborted) throw new Error('Cancelled.')
    const executable = claudeExecutable(env, claudePath)
    const { query } = await import('@anthropic-ai/claude-agent-sdk')
    const abortController = new AbortController()
    const timer = setTimeout(() => abortController.abort(), ANSWER_TIMEOUT_MS)
    const cancel = () => abortController.abort()
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const messages = query({
        prompt,
        options: {
          systemPrompt: system,
          tools: [],
          maxTurns: 1,
          settingSources: [],
          persistSession: false,
          cwd,
          env: scrubbedEnv(env),
          abortController,
          ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
        },
      })
      for await (const message of messages) {
        if (message.type !== 'result') continue
        if (message.subtype === 'success' && !message.is_error) {
          const { usage } = message
          return {
            text: message.result,
            usage: {
              // Tokens written to the cache count as input, as a session's do.
              inputTokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0),
              cacheReadTokens: usage.cache_read_input_tokens ?? 0,
              outputTokens: usage.output_tokens,
              costUsd: roundCost(message.total_cost_usd),
              turns: message.num_turns || 1,
            },
          }
        }
        throw new Error((message.subtype === 'success' ? message.result : message.errors.join(' ')) || "Claude couldn't answer.")
      }
      throw new Error("Claude couldn't answer.")
    } catch (error) {
      if (signal?.aborted) throw new Error('Cancelled.')
      if (abortController.signal.aborted) throw new Error('Claude took too long to answer.')
      throw error
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
    }
  }
}

/** A plan usage window: the percent of it used, 0–100, and when it resets. */
export type UsageWindow = { window: string; utilization: number | null; resetsAt: number | null }

/** Claude's plan usage windows, or unavailable where plan limits don't apply: an API key, Bedrock or Vertex. */
export type PlanUsage = { available: false } | { available: true; windows: UsageWindow[] }

/** Reads Claude's plan usage, giving up when `signal` aborts. Tests inject one. */
export type UsageReader = (signal: AbortSignal) => Promise<PlanUsage>

const UNKNOWN_SHAPE = 'Claude reported usage in a shape Gouda doesn’t know.'

/** Claude's `/usage` reply as plan usage. The API is experimental, so a reply in any other shape is an error. */
function planUsage(reply: unknown): PlanUsage {
  const { rate_limits_available: available, rate_limits: limits } = (reply ?? {}) as { rate_limits_available?: unknown; rate_limits?: unknown }
  if (available === false) return { available: false }
  if (available !== true || !limits || typeof limits !== 'object') throw new Error(UNKNOWN_SHAPE)
  const windows: UsageWindow[] = []
  for (const [window, value] of Object.entries(limits)) {
    if (!value || typeof value !== 'object' || !('resets_at' in value)) continue
    const { utilization = null, resets_at: resetsAt } = value as { utilization?: unknown; resets_at: unknown }
    if ((utilization !== null && typeof utilization !== 'number') || (resetsAt !== null && typeof resetsAt !== 'string')) throw new Error(UNKNOWN_SHAPE)
    const at = resetsAt === null ? NaN : Date.parse(resetsAt)
    windows.push({ window, utilization, resetsAt: Number.isNaN(at) ? null : at })
  }
  return { available: true, windows }
}

/**
 * Reads the plan usage Claude Code's `/usage` shows, through the Agent SDK's usage control request. The
 * query streams its input and is closed once Claude answers, so no message is sent and nothing is spent.
 */
export function claudeUsageReader(env: NodeJS.ProcessEnv, claudePath: () => string | null, query?: typeof sdkQuery): UsageReader {
  return async (signal) => {
    const executable = claudeExecutable(env, claudePath)
    const run = query ?? (await import('@anthropic-ai/claude-agent-sdk')).query
    let release = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    const noMessages: AsyncIterable<SDKUserMessage> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          await released
          return { done: true, value: undefined }
        },
      }),
    }
    const abortController = new AbortController()
    const session = run({
      prompt: noMessages,
      options: {
        tools: [],
        settingSources: [],
        persistSession: false,
        env: scrubbedEnv(env),
        abortController,
        ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
      },
    })
    const stop = () => abortController.abort()
    signal.addEventListener('abort', stop, { once: true })
    try {
      const gaveUp = new Promise<never>((_, reject) => abortController.signal.addEventListener('abort', () => reject(new Error('Gave up reading Claude’s usage.')), { once: true }))
      if (signal.aborted) stop()
      return planUsage(await Promise.race([session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(), gaveUp]))
    } finally {
      signal.removeEventListener('abort', stop)
      release()
      session.close()
    }
  }
}
