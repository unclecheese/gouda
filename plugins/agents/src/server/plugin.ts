import { startedByPerson } from '@gouda/protocol/domain.ts'
import { badRequest, conflict, notFound } from '@gouda/server/http.ts'
import { claudeGenerator, type ClaudeGenerator, type UsageReader } from '@gouda/server/claude.ts'
import type { ServerPlugin, ServiceContext } from '@gouda/server/service.ts'
import { sentSections, type ContextSent } from '../contract/context.ts'
import type { ExternalSession } from '../contract/external.ts'
import type { McpServers } from '../contract/mcp.ts'
import type { ExecuteTurn } from '../contract/turns.ts'
import { Attachments, type ImageLimits } from './attachments.ts'
import { listClaudeSessions } from './claude-sessions.ts'
import { CONTEXT_TRAILER, ContextSections, contextTool, type ContextOf, type ContextSection } from './context.ts'
import { claudeLaunch, type AcpLaunch } from './harness.ts'
import { MCP_PATH, McpEndpoint } from './mcp.ts'
import { mcpConfigScopes } from './mcp-config.ts'
import { promptFiles } from './prompt-files.ts'
import { AgentRuntime } from './runtime.ts'
import { SessionStore } from './store.ts'
import { AgentTools, GOUDA_SERVER, type AgentTool } from './tools.ts'
import { LimitsTracker, type UsageTiming } from './usage.ts'
import { unreadTool } from './unread-tool.ts'
import { worktreeTool, type WorktreeToolDeps } from './worktree-tool.ts'

export type AgentsPluginOptions = {
  /** Replaces the Claude launch, for tests. */
  launch?: () => AcpLaunch
  /** Replaces reading Claude Code's own sessions, for tests. */
  listClaudeSessions?: (cwd: string) => Promise<ExternalSession[]>
  /** What Claude is told about a worktree, appended to its system prompt whenever a session starts or resumes. */
  sections?: ContextSection[]
  /** Gouda's tools for Claude, from other plugins' `agentTools`. */
  tools?: AgentTool[]
  /** How long a session sits idle before its Claude stops, for tests. */
  idleMs?: number
  /** How many sessions' Claudes run at once before the least recently used idle one stops, for tests. */
  maxDrivers?: number
  /** Reads Claude's plan usage, as `/usage` does. Without it, the usage meter has only the readings Claude sends during turns. */
  readUsage?: (ctx: ServiceContext) => UsageReader
  /** When plan usage is read, for tests. */
  usageTiming?: Partial<UsageTiming>
  /** Replaces the caps on tool images, for tests. */
  images?: Partial<ImageLimits>
  /** Asks Claude for a session's title from its first prompt. */
  claude?: ClaudeGenerator
}

export type AgentsPlugin = ServerPlugin & {
  /** Runs one Claude turn in a worktree and resolves when it ends. For other plugins, once the service has started. */
  executeTurn: ExecuteTurn
  /** Stops the Claude process behind each session a workflow run started. The sessions stay, and a later turn starts Claude again. */
  stopRunSessions(runId: string): Promise<void>
  /** Each worktree a workflow run has a session still open in, and when anything last happened in one of them there. */
  openRunSessions(): Array<{ runId: string; worktreeId: string; activeAt: number }>
  /** Closes the sessions a workflow run started in the worktree, other than one still working. A later turn in one opens it again. */
  closeRunSessions(runId: string, worktreeId: string): Promise<void>
  /** Closes one session, stopping its Claude process. A later turn in it opens it again. */
  closeSession(sessionId: string): Promise<void>
  /** Says so when a Claude turn, a person's or a workflow step's, is running in the worktree, or waiting on them mid-turn. */
  busy(worktreeId: string): string | null
}

export function agentsPlugin(options: AgentsPluginOptions = {}): AgentsPlugin {
  const sections = new ContextSections(options.sections ?? [])
  let contextOf: ContextOf = async () => {
    throw new Error('The agents plugin has not started.')
  }
  let worktreeDeps: WorktreeToolDeps | null = null
  const tools = new AgentTools([
    contextTool(options.sections ?? [], (worktreeId, include) => contextOf(worktreeId, include)),
    worktreeTool(() => worktreeDeps),
    unreadTool((sessionId) => ready().markUnread(sessionId)),
    ...(options.tools ?? []),
  ])
  let started: AgentRuntime | null = null
  const ready = (): AgentRuntime => {
    if (!started) throw new Error('The agents plugin has not started.')
    return started
  }
  return {
    id: 'agents',
    executeTurn: async (request) => ready().executeTurn(request),
    stopRunSessions: async (runId) => ready().stopRunSessions(runId),
    openRunSessions: () => started?.openRunSessions() ?? [],
    closeRunSessions: async (runId, worktreeId) => ready().closeRunSessions(runId, worktreeId),
    closeSession: async (sessionId) => {
      await ready().close(sessionId)
    },
    busy: (worktreeId) => {
      const working = started?.list(worktreeId).filter((s) => s.state === 'running' || s.state === 'needs_input') ?? []
      if (working.some(startedByPerson)) return 'Claude is working in this worktree.'
      if (working.some((s) => s.origin?.kind === 'workflow')) return 'A workflow step’s Claude is working in this worktree.'
      return working.length ? 'Claude is writing a review guide in this worktree.' : null
    },
    init(ctx) {
      const store = new SessionStore(ctx.dataDir)
      const attachments = new Attachments(store.db, ctx.dataDir, options.images)
      const limits = new LimitsTracker({ store, events: ctx.events, read: options.readUsage?.(ctx) ?? null, timing: options.usageTiming })
      contextOf = (worktreeId, include) => {
        const worktree = ctx.worktrees.get(worktreeId)
        const project = ctx.projects.get(worktree.projectId)
        const selection = store.selection(worktree.id)
        return sections.assemble(worktree, project.githubRepo ?? project.name, sections.include(include, selection), sections.leftOut(selection))
      }
      const mcp: McpEndpoint = new McpEndpoint(tools, ctx.baseUrl, (caller, request, signal) => runtime.ask(caller.sessionId, request, signal))
      const runtime: AgentRuntime = new AgentRuntime({
        store,
        events: ctx.events,
        limits,
        env: ctx.env,
        processes: ctx.processes,
        cwdFor: (worktreeId) => ctx.worktrees.get(worktreeId).path,
        contextFor: async (worktreeId) => (await contextOf(worktreeId)).block || null,
        launch: options.launch ?? (() => claudeLaunch(ctx.env, ctx.settings.get().claudePath)),
        defaultMode: () => ctx.settings.get().claudePermissionMode ?? undefined,
        grantTools: (caller, readOnly) => mcp.grant(caller, readOnly),
        labelTool: (call) => tools.label(call),
        askTool: (title, rawInput, caller) => tools.ask(title, rawInput, caller),
        saveImage: (worktreeId, image) => attachments.save(worktreeId, image),
        idleMs: options.idleMs,
        maxDrivers: options.maxDrivers,
        generate: options.claude ?? claudeGenerator(ctx.env, () => ctx.settings.get().claudePath),
      })
      started = runtime
      worktreeDeps = {
        worktrees: ctx.worktrees,
        projects: ctx.projects,
        worktreeOps: ctx.worktreeOps,
        startSession: (worktreeId, prompt) => {
          const session = runtime.create(worktreeId)
          runtime.send(session.id, prompt)
          return session.id
        },
      }
      limits.refresh()
      // A workflow step's session goes unlisted: its run is listed instead.
      ctx.onQuitConcerns(() => ({ sessions: runtime.list().filter((s) => (s.state === 'running' || s.state === 'needs_input') && startedByPerson(s)).map((s) => s.title) }))
      ctx.keepAwakeWhile(() => runtime.list().some((s) => s.state === 'running'), ['agents:session', 'agents:sessions-changed'])
      ctx.onArchive(async (worktree) => {
        await runtime.stopWorktree(worktree.id)
        attachments.deleteForWorktree(worktree.id)
      })
      ctx.onDelete(async (worktree) => {
        await runtime.deleteWorktree(worktree.id)
        attachments.deleteForWorktree(worktree.id)
      })
      ctx.onClose(async () => {
        started = null
        worktreeDeps = null
        limits.stop()
        await runtime.shutdown()
        store.close()
      })

      const listExternal = options.listClaudeSessions ?? listClaudeSessions
      const resumable = async (worktreeId: string) => {
        const open = new Set(runtime.list().flatMap((s) => (s.closedAt == null && s.acpSessionId ? [s.acpSessionId] : [])))
        const sessions = await listExternal(ctx.worktrees.get(worktreeId).path)
        return { open, sessions: [...sessions].sort((a, b) => b.updatedAt - a.updatedAt) }
      }

      const { app } = ctx
      app.all(MCP_PATH, (c) => mcp.handle(c.req.raw))
      app.get('/v1/worktrees/:id/claude-sessions', async (c) => {
        const { open, sessions } = await resumable(c.req.param('id'))
        const spent = new Map<string, number>()
        for (const { acpSessionId, usage } of runtime.list()) {
          if (acpSessionId && usage) spent.set(acpSessionId, (spent.get(acpSessionId) ?? 0) + usage.costUsd)
        }
        return c.json(sessions.filter((s) => !open.has(s.id)).map((s) => (spent.has(s.id) ? { ...s, costUsd: spent.get(s.id) } : s)))
      })
      app.get('/v1/worktrees/:id/mcp-servers', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        const gouda = { name: GOUDA_SERVER, tools: tools.list().map((tool) => tool.name) }
        return c.json({ gouda, scopes: await mcpConfigScopes(worktree.path, ctx.env) } satisfies McpServers)
      })
      app.get('/v1/worktrees/:id/context', async (c) => c.json(await contextOf(c.req.param('id'), c.req.query('include'))))
      app.put('/v1/worktrees/:id/context/selection', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        const change: unknown = await c.req.json().catch(() => null)
        if (!change || typeof change !== 'object' || Array.isArray(change) || Object.values(change).some((v) => typeof v !== 'boolean')) {
          throw badRequest('invalid_selection', 'A selection maps section ids to true or false.')
        }
        store.setSelection(worktree.id, sections.curate(store.selection(worktree.id), change as Record<string, boolean>))
        return c.json(await contextOf(worktree.id))
      })
      app.get('/v1/agents/images/:id', (c) => {
        const image = attachments.read(c.req.param('id'))
        if (!image) throw notFound('Image')
        return c.body(new Uint8Array(image.bytes), 200, {
          'content-type': image.mimeType,
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, no-store',
        })
      })
      app.get('/v1/sessions', (c) => c.json(runtime.list(c.req.query('worktreeId'))))
      app.get('/v1/sessions/glance', (c) => c.json(runtime.glances()))
      app.get('/v1/usage/limits', (c) => c.json(limits.current()))
      app.post('/v1/worktrees/:id/sessions', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        if (worktree.archivedAt != null || worktree.provisioning) {
          return c.json({ error: 'worktree_unavailable', message: 'That worktree is archived or still being created.' }, 409)
        }
        const { resume } = await c.req.json().catch(() => ({}))
        if (typeof resume !== 'string') return c.json(runtime.create(worktree.id), 201)
        const { open, sessions } = await resumable(worktree.id)
        const external = sessions.find((s) => s.id === resume)
        if (!external) throw notFound('Claude session')
        if (open.has(resume)) throw conflict('session_open', 'That session is already open in Gouda.')
        return c.json(runtime.create(worktree.id, { acpSessionId: external.id, title: external.title }), 201)
      })
      app.get('/v1/sessions/:id/commands', (c) => c.json(runtime.commands(c.req.param('id'))))
      app.get('/v1/sessions/:id/events', (c) => c.json(runtime.transcript(c.req.param('id'))))
      app.post('/v1/sessions/:id/prompt', async (c) => {
        const { text, files, now } = await c.req.json()
        const session = store.get(c.req.param('id'))
        if (!session) throw notFound('Session')
        const attached = files == null ? undefined : await promptFiles(files, (image) => attachments.save(session.worktreeId, image))
        return c.json(runtime.send(session.id, typeof text === 'string' ? text : '', attached, now === true), 202)
      })
      app.get('/v1/sessions/:id/queue', (c) => c.json(runtime.queued(c.req.param('id'))))
      app.delete('/v1/sessions/:id/queue/:promptId', (c) => {
        runtime.unqueue(c.req.param('id'), c.req.param('promptId'))
        return c.body(null, 204)
      })
      app.post('/v1/sessions/:id/queue/:promptId/now', (c) => {
        runtime.interject(c.req.param('id'), c.req.param('promptId'))
        return c.body(null, 204)
      })
      app.post('/v1/sessions/:id/queue/:promptId/branch', (c) => {
        const session = store.get(c.req.param('id'))
        if (!session) throw notFound('Session')
        if (ctx.worktrees.get(session.worktreeId).archivedAt != null) throw conflict('worktree_unavailable', 'That worktree is archived.')
        return c.json(runtime.branch(session.id, c.req.param('promptId')), 201)
      })
      app.post('/v1/sessions/:id/branch', async (c) => {
        const { text, files } = await c.req.json().catch(() => ({}))
        const session = store.get(c.req.param('id'))
        if (!session) throw notFound('Session')
        if (ctx.worktrees.get(session.worktreeId).archivedAt != null) throw conflict('worktree_unavailable', 'That worktree is archived.')
        const attached = files == null ? undefined : await promptFiles(files, (image) => attachments.save(session.worktreeId, image))
        return c.json(runtime.branchFrom(session.id, typeof text === 'string' ? text : '', attached), 201)
      })
      app.post('/v1/sessions/:id/context', async (c) => {
        const session = store.get(c.req.param('id'))
        if (!session) throw notFound('Session')
        const context = await contextOf(session.worktreeId)
        if (!context.block) throw badRequest('nothing_selected', 'Nothing selected.')
        const { queued } = runtime.send(session.id, `${context.block}\n\n${CONTEXT_TRAILER}`)
        return c.json({ queued, sections: sentSections(context) } satisfies ContextSent)
      })
      app.post('/v1/sessions/:id/cancel', async (c) => {
        await runtime.cancel(c.req.param('id'))
        return c.body(null, 204)
      })
      app.post('/v1/sessions/:id/requests/:requestId', async (c) => {
        runtime.resolve(c.req.param('id'), c.req.param('requestId'), await c.req.json())
        return c.body(null, 204)
      })
      app.put('/v1/sessions/:id/mode', async (c) => {
        const { mode } = await c.req.json().catch(() => ({}))
        return c.json(await runtime.setMode(c.req.param('id'), typeof mode === 'string' ? mode : ''))
      })
      app.put('/v1/sessions/:id/model', async (c) => {
        const { model } = await c.req.json().catch(() => ({}))
        return c.json(await runtime.setConfig(c.req.param('id'), 'model', typeof model === 'string' ? model : ''))
      })
      app.put('/v1/sessions/:id/effort', async (c) => {
        const { effort } = await c.req.json().catch(() => ({}))
        return c.json(await runtime.setConfig(c.req.param('id'), 'effort', typeof effort === 'string' ? effort : ''))
      })
      app.put('/v1/sessions/:id/remote', async (c) => {
        const { enabled } = await c.req.json().catch(() => ({}))
        return c.json(await runtime.setRemote(c.req.param('id'), enabled === true))
      })
      app.patch('/v1/sessions/:id', async (c) => c.json(runtime.rename(c.req.param('id'), String((await c.req.json()).title ?? ''))))
      app.post('/v1/sessions/:id/close', async (c) => c.json(await runtime.close(c.req.param('id'))))
      app.post('/v1/sessions/:id/seen', (c) => c.json(runtime.seen(c.req.param('id'))))
      app.post('/v1/sessions/:id/fork', (c) => {
        const session = store.get(c.req.param('id'))
        if (!session) throw notFound('Session')
        const worktree = ctx.worktrees.get(session.worktreeId)
        if (worktree.archivedAt != null) throw conflict('worktree_unavailable', 'That worktree is archived.')
        return c.json(runtime.fork(session.id), 201)
      })
    },
  }
}
