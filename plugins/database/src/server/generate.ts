import { findOnPath, scrubbedEnv } from '@gouda/server/child-env.ts'
import { badRequest } from '@gouda/server/http.ts'
import { MAX_GENERATE_EXAMPLES, MAX_GENERATE_PROMPT, type DatabaseGenerate, type DatabaseSavedQuery } from '../contract.ts'

/** One request to Claude: the system prompt carrying the schema, the user's description, and the worktree to run in. */
export type SqlRequest = { system: string; prompt: string; cwd: string; signal?: AbortSignal }

/** Claude's reply to a request. The plugin strips any code fences from it. */
export type SqlGenerator = (request: SqlRequest) => Promise<string>

const CONTEXT_MAX_CHARS = 16_000
const GENERATE_TIMEOUT_MS = 120_000

const PREAMBLE = [
  'You write PostgreSQL for a database whose schema is given below.',
  'Return ONLY a single valid PostgreSQL query.',
  'Do not wrap it in markdown code fences. Do not add prose, comments, or explanation.',
  'Your entire reply must be executable as-is by PostgreSQL.',
].join(' ')

/** The description, trimmed, and the example ids. Blank, oversized or malformed input is refused, never truncated. */
export function generateInput(input: Record<string, unknown>): Required<DatabaseGenerate> {
  const { prompt, queryIds = [] } = input
  if (typeof prompt !== 'string' || !prompt.trim()) throw badRequest('invalid_prompt', 'Say what the query should return.')
  if (prompt.trim().length > MAX_GENERATE_PROMPT) throw badRequest('too_long', `The description is longer than ${MAX_GENERATE_PROMPT} characters.`)
  if (!Array.isArray(queryIds) || !queryIds.every((id) => typeof id === 'string')) throw badRequest('invalid_examples', 'Send the example queries as a list of ids.')
  if (queryIds.length > MAX_GENERATE_EXAMPLES) throw badRequest('too_many_examples', `Choose at most ${MAX_GENERATE_EXAMPLES} example queries.`)
  return { prompt: prompt.trim(), queryIds }
}

const exampleText = (query: DatabaseSavedQuery): string => {
  const notes = query.notes.trim()
  return [`-- ${query.name}`, ...(notes ? [`-- ${notes.replace(/\n/g, '\n-- ')}`] : []), query.sql.trim()].join('\n')
}

/**
 * The schema always goes in whole. The notes and examples follow it and share one budget, cut as a
 * block, because the schema matters more than the last example.
 */
export function systemPrompt(schema: string, notes: string, examples: readonly DatabaseSavedQuery[]): string {
  const extras: string[] = []
  if (notes.trim()) extras.push(`Schema notes:\n\n${notes.trim()}`)
  if (examples.length) extras.push(`Example queries, hand-written and known to be correct for this database:\n\n${examples.map(exampleText).join('\n\n')}`)
  const context = extras.join('\n\n').slice(0, CONTEXT_MAX_CHARS)
  return `${PREAMBLE}\n\nDatabase schema:\n\n${schema}${context ? `\n\n${context}` : ''}`
}

/** The reply without the code fence Claude sometimes wraps it in despite the preamble. */
export function stripSqlFences(text: string): string {
  const trimmed = text.trim()
  const fenced = /^```[a-zA-Z]*\r?\n?([\s\S]*?)\r?\n?```$/.exec(trimmed)
  return (fenced ? fenced[1]! : trimmed).trim()
}

/**
 * A one-shot Claude call through the Agent SDK, with no tools, no settings and no saved session. It
 * runs the CLI at the configured `claudePath`, else `claude` on the PATH, else the SDK's own, so it
 * uses the user's Claude login.
 */
export function claudeSqlGenerator(env: NodeJS.ProcessEnv, claudePath: () => string | null): SqlGenerator {
  return async ({ system, prompt, cwd, signal }) => {
    const configured = claudePath()
    const executable = findOnPath(configured || 'claude', env)
    if (configured && !executable) throw new Error(`The Claude CLI at ${configured} wasn't found. Check the path in Settings.`)
    const { query } = await import('@anthropic-ai/claude-agent-sdk')
    const abortController = new AbortController()
    const timer = setTimeout(() => abortController.abort(), GENERATE_TIMEOUT_MS)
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
        if (message.subtype === 'success' && !message.is_error) return message.result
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
