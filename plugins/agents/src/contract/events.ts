import type { PermissionMode, SessionChoice, Usage } from '@gouda/protocol/domain.ts'
import type { PlanLimit } from './limits.ts'
// Normalized transcript events, a trimmed copy of acorn's AgentNormalizedEvent
// (plugins/agents/src/contract/wire.ts @ 4311a678e).

export type AgentPermissionOption = {
  id: string
  label: string
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | 'other'
}

export type AgentQuestion = {
  id: string
  header?: string
  prompt: string
  options?: Array<{ id: string; label: string; description?: string }>
  multiple?: boolean
}

/** An image a tool call showed, whose bytes the service serves at `/v1/agents/images/:id`. */
export type AgentToolImage = { id: string; mimeType: string }

/** A file sent with a prompt, as the transcript and queue show it. An image Claude saw as one carries the id it's drawn by. */
export type PromptFile = { name: string; size?: number; mimeType?: string; path?: string; folder?: true; image?: AgentToolImage }

/** A file to send with a prompt: one on disk by its path, or one pasted, its bytes in base64. */
export type PromptFileInput = { path: string } | { name: string; mimeType: string; data: string }

export type AgentToolCall = {
  id: string
  title: string
  kind?: string
  /** Absent means unchanged: an update that only carries output must not reset a finished call. */
  status?: 'pending' | 'running' | 'completed' | 'failed'
  input?: string
  output?: string
  /** Lines added and removed, summed across the call's file changes. */
  additions?: number
  deletions?: number
  /** What the row is about: a file, folder, command, pattern or URL. */
  path?: string
  /** The file the call reads or writes, when it names one, and the 1-based line it points at. */
  filePath?: string
  line?: number
  /** The row's own verb and subject, for a call that names them rather than leaving them to its kind and path. */
  verb?: string
  subject?: string
  /** Absent means unchanged, as for `status`. */
  images?: AgentToolImage[]
}

export type AgentPlanEntry = { id: string; text: string; status: 'pending' | 'in_progress' | 'completed' }

export type AgentUsage = { contextUsed?: number; contextSize?: number; cost?: { amount: number; currency: string } }

/** A slash command or skill Claude offers in this session. */
export type AgentCommand = { name: string; description: string; hint?: string }

export type AgentRequestKind = 'permission' | 'question' | 'elicitation'

export type AgentEvent =
  | { type: 'user_message'; text: string; messageId?: string; append?: boolean; files?: PromptFile[] }
  | { type: 'assistant_message'; text: string; messageId?: string; append?: boolean }
  | { type: 'reasoning'; text: string; messageId?: string; append?: boolean }
  | { type: 'tool'; tool: AgentToolCall }
  | { type: 'plan'; entries: AgentPlanEntry[] }
  | { type: 'usage'; usage: AgentUsage }
  | { type: 'plan_limit'; limit: Omit<PlanLimit, 'at'> }
  | { type: 'commands'; commands: AgentCommand[] }
  | {
    type: 'request'; requestId: string; kind: AgentRequestKind; title: string; detail?: string
    /** What the tool asked about would post, as plain text to read before answering. */
    body?: string
    options?: AgentPermissionOption[]; questions?: AgentQuestion[]; resolution?: unknown
  }
  | { type: 'request_resolved'; requestId: string; resolution: unknown }
  | { type: 'file_change'; path: string; patch: string; changeId: string; snippet?: boolean }
  | { type: 'session_title'; title: string }
  /** The permission mode the session runs in, and the ones Claude offers when it says. */
  | { type: 'permission_mode'; mode: string; available?: PermissionMode[] }
  /** The model and effort the session runs with, and the ones Claude offers. Efforts are empty while the model has none. */
  | { type: 'session_config'; model: string; models: SessionChoice[]; effort: string | null; efforts: SessionChoice[] }
  /** The state Remote Control's connection to claude.ai is in, as Claude reports it. */
  | { type: 'remote_state'; state: string }
  /** Whether Claude is working on a turn of its own, such as one a background task finishing started. */
  | { type: 'claude_working'; working: boolean }
  /** A background task, such as a shell command or a subagent, starting or settling. */
  | { type: 'background_task'; taskId: string; running: boolean }
  /** What will wake Claude after its turn: the background tasks still going, and how many wakeups or crons it has set. */
  | { type: 'waiting_on'; taskIds: string[]; crons: number }
  /** `usage` is what the turn spent, a cost Claude reports after it ended included. */
  | { type: 'turn_completed'; stopReason?: string; usage?: Usage }
  | { type: 'error'; code: string; message: string }
  | { type: 'diagnostic'; level: 'info' | 'warning'; message: string }

/** A stored transcript row. Streaming updates to the same message or tool call rewrite one row. */
export type AgentEventRecord = { sessionId: string; seq: number; event: AgentEvent; at: number }

export type RequestResolution = { optionId: string } | { answers: Record<string, string | string[]> } | { cancelled: true }

/** A prompt sent while Claude was busy, waiting for the session's next turn. */
/** A prompt waiting on Claude's turn: after it ends, or `sent` into it, for Claude to read at its next step. */
export type QueuedPrompt = { id: string; text: string; files?: PromptFile[]; sent?: true }

/** What `agents:queue` carries whenever a session's queued prompts change. */
export type QueueChanged = { sessionId: string; queue: QueuedPrompt[] }
