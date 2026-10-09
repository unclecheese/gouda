import { roundCost, type Usage } from '@gouda/protocol/domain.ts'
import { findOnPath, scrubbedEnv } from './child-env.ts'

/** One question for Claude: the system prompt, the question, the folder to run in, and a signal that cancels it. */
export type ClaudeRequest = { system: string; prompt: string; cwd: string; signal?: AbortSignal }

/** Claude's answer as text, and what it spent. */
export type ClaudeReply = { text: string; usage: Usage }

/** Asks Claude one question. Tests inject one that answers from a script. */
export type ClaudeGenerator = (request: ClaudeRequest) => Promise<ClaudeReply>

const ANSWER_TIMEOUT_MS = 120_000

/**
 * A one-shot Claude call through the Agent SDK, with no tools, no settings and no saved session. It
 * runs the CLI at the configured `claudePath`, else `claude` on the PATH, else the SDK's own, so it
 * uses the user's Claude login.
 */
export function claudeGenerator(env: NodeJS.ProcessEnv, claudePath: () => string | null): ClaudeGenerator {
  return async ({ system, prompt, cwd, signal }) => {
    if (signal?.aborted) throw new Error('Cancelled.')
    const configured = claudePath()
    const executable = findOnPath(configured || 'claude', env)
    if (configured && !executable) throw new Error(`The Claude CLI at ${configured} wasn't found. Check the path in Settings.`)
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
