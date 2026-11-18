import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import type { CommandContext } from '@gouda/core/command/context.ts'
import { isLive, type Project, type Worktree } from '@gouda/protocol/domain.ts'
import { conflict, notFound } from '@gouda/server/http.ts'
import type { ServerPlugin, ServiceContext } from '@gouda/server/service.ts'
import type { Badge, BadgeActionLog, BadgeActionResult, BadgeState, PersonalBadgeFile, ProjectBadges, RunBadgeAction } from '../contract.ts'
import { personalBadges, personalTemplate, readBadges } from './files.ts'
import { moveLegacyBadges } from './legacy.ts'
import { ActionLogs } from './logs.ts'
import { badgeContext, badgeLink, badgeState, DEFAULT_TIMEOUTS, paramValues, runBadgeAction, type BadgeRunner, type BadgeTimeouts, type BadgeWorkflows } from './state.ts'

export type BadgesPluginOptions = {
  /** Shorter limits, for tests. */
  timeouts?: Partial<BadgeTimeouts>
  /** The folder whose `.gouda/badges.toml` holds personal badges. Defaults to the home folder. */
  home?: string
  /** Starts the workflows that workflow actions name. Without it, those actions say workflows can't run. */
  workflows?: BadgeWorkflows
}

/** Where one of a project's badges links for `context`, its link command run in `cwd`, or why it has no link there. */
export type BadgeLinker = (projectId: string, badgeId: string, context: CommandContext, cwd: string) => Promise<{ url: string | null; error: string | null }>

export type BadgesPlugin = ServerPlugin & {
  link: BadgeLinker
  /** The badge's label, or null when the project has no such badge. */
  label(projectId: string, badgeId: string): Promise<string | null>
}

/** Each project's title bar badges, read from its badge files, and checked and acted on in a worktree when the title bar asks. */
export function badgesPlugin(options: BadgesPluginOptions = {}): BadgesPlugin {
  const home = options.home ?? homedir()
  let started: { ctx: ServiceContext; runner: BadgeRunner } | null = null

  const read = (ctx: ServiceContext, project: Project): Promise<ProjectBadges> => readBadges(project, ctx.git, home)
  const badgeOf = async (ctx: ServiceContext, project: Project, badgeId: string): Promise<Badge | null> =>
    (await read(ctx, project)).badges.find((each) => each.id === badgeId) ?? null

  return {
    id: 'badges',
    label: async (projectId, badgeId) => {
      if (!started) throw new Error('The badges plugin has not started.')
      return (await badgeOf(started.ctx, started.ctx.projects.get(projectId), badgeId))?.label ?? null
    },
    link: async (projectId, badgeId, context, cwd) => {
      if (!started) throw new Error('The badges plugin has not started.')
      const badge = await badgeOf(started.ctx, started.ctx.projects.get(projectId), badgeId)
      if (!badge) return { url: null, error: 'That badge is gone. Pick another in Project settings › Stacks.' }
      return badgeLink(badge, context, { path: cwd }, started.runner)
    },
    init(ctx) {
      try {
        moveLegacyBadges(ctx.dataDir, home, (id) => ctx.projects.list().find((project) => project.id === id) ?? null)
      } catch (error) {
        console.error('Couldn’t move the badges saved in Project settings to ~/.gouda/badges.toml:', error)
      }
      const logs = new ActionLogs(ctx.events)
      const runner: BadgeRunner = { env: ctx.env, processes: ctx.processes, timeouts: { ...DEFAULT_TIMEOUTS, ...options.timeouts }, workflows: options.workflows, logs }
      started = { ctx, runner }
      ctx.onClose(() => {
        started = null
      })
      // One check, and one run of each action, at a time per worktree, which a second ask joins.
      const inFlight = new Map<string, Promise<unknown>>()
      const once = <T>(key: string, work: () => Promise<T>): Promise<T> => {
        const running = inFlight.get(key) as Promise<T> | undefined
        if (running) return running
        const begun = work().finally(() => inFlight.delete(key))
        inFlight.set(key, begun)
        return begun
      }
      const find = async (worktreeId: string, badgeId: string): Promise<{ worktree: Worktree; project: Project; badge: Badge }> => {
        const worktree = ctx.worktrees.get(worktreeId)
        if (!isLive(worktree)) throw conflict('worktree_unavailable', 'That worktree is archived or still being created.')
        const project = ctx.projects.get(worktree.projectId)
        const badge = await badgeOf(ctx, project, badgeId)
        if (!badge) throw notFound('Badge')
        return { worktree, project, badge }
      }

      const { app } = ctx
      app.get('/v1/projects/:id/badges', async (c) => c.json((await read(ctx, ctx.projects.get(c.req.param('id')))) satisfies ProjectBadges))
      app.post('/v1/projects/:id/badges/personal', (c) => {
        const project = ctx.projects.get(c.req.param('id'))
        const path = personalBadges(home)
        if (!existsSync(path)) {
          mkdirSync(dirname(path), { recursive: true })
          writeFileSync(path, personalTemplate(project), { flag: 'wx' })
        }
        return c.json({ path } satisfies PersonalBadgeFile)
      })
      app.get('/v1/worktrees/:id/badges/logs', (c) => c.json(logs.list(ctx.worktrees.get(c.req.param('id')).id) satisfies BadgeActionLog[]))
      app.get('/v1/worktrees/:id/badges/:badge/state', async (c) => {
        const { worktree, project, badge } = await find(c.req.param('id'), c.req.param('badge'))
        const state = await once(`${worktree.id}/${badge.id}`, () => badgeState(badge, badgeContext(project, worktree), worktree, runner))
        return c.json(state satisfies BadgeState)
      })
      app.post('/v1/worktrees/:id/badges/:badge/actions/:action', async (c) => {
        const { worktree, project, badge } = await find(c.req.param('id'), c.req.param('badge'))
        const action = badge.actions.find((each) => each.id === c.req.param('action'))
        if (!action) throw notFound('Action')
        const body = (await c.req.json().catch(() => ({}))) as RunBadgeAction
        const values = paramValues(action, body.params)
        const result = await once(`${worktree.id}/${badge.id}/${action.id}`, () => runBadgeAction(badge, action, badgeContext(project, worktree), worktree, runner, values))
        return c.json(result satisfies BadgeActionResult)
      })
    },
  }
}
