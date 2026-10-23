import type { CommandContext } from '@gouda/core/command/context.ts'
import { isLive, type Worktree } from '@gouda/protocol/domain.ts'
import { conflict, notFound } from '@gouda/server/http.ts'
import type { ServerPlugin, ServiceContext } from '@gouda/server/service.ts'
import type { Badge, BadgeActionResult, BadgesChanged, BadgeState, ProjectBadges } from '../contract.ts'
import { badgeContext, badgeLink, badgeState, DEFAULT_TIMEOUTS, runBadgeAction, type BadgeRunner, type BadgeTimeouts } from './state.ts'
import { BadgeStore, parseBadges } from './store.ts'

export type BadgesPluginOptions = {
  /** Shorter limits, for tests. */
  timeouts?: Partial<BadgeTimeouts>
}

/** Where one of a project's badges links for `context`, its link command run in `cwd`, or why it has no link there. */
export type BadgeLinker = (projectId: string, badgeId: string, context: CommandContext, cwd: string) => Promise<{ url: string | null; error: string | null }>

export type BadgesPlugin = ServerPlugin & {
  link: BadgeLinker
  /** The badge's label, or null when the project has no such badge. */
  label(projectId: string, badgeId: string): string | null
}

/** Each project's title bar badges, checked and acted on in a worktree when the title bar asks. */
export function badgesPlugin(options: BadgesPluginOptions = {}): BadgesPlugin {
  let started: { store: BadgeStore; runner: BadgeRunner } | null = null
  return {
    id: 'badges',
    label: (projectId, badgeId) => started?.store.badges(projectId).find((each) => each.id === badgeId)?.label ?? null,
    link: async (projectId, badgeId, context, cwd) => {
      if (!started) throw new Error('The badges plugin has not started.')
      const badge = started.store.badges(projectId).find((each) => each.id === badgeId)
      if (!badge) return { url: null, error: 'That badge is gone. Pick another in Project settings › Stacks.' }
      return badgeLink(badge, context, { path: cwd }, started.runner)
    },
    init(ctx) {
      const store = new BadgeStore(ctx.dataDir)
      ctx.onClose(() => {
        started = null
        store.close()
      })
      ctx.onRemoveProject((project) => store.forgetProject(project.id))
      const runner: BadgeRunner = { env: ctx.env, processes: ctx.processes, timeouts: { ...DEFAULT_TIMEOUTS, ...options.timeouts } }
      started = { store, runner }
      // One check, and one run of each action, at a time per worktree, which a second ask joins.
      const inFlight = new Map<string, Promise<unknown>>()
      const once = <T>(key: string, work: () => Promise<T>): Promise<T> => {
        const running = inFlight.get(key) as Promise<T> | undefined
        if (running) return running
        const started = work().finally(() => inFlight.delete(key))
        inFlight.set(key, started)
        return started
      }

      const { app } = ctx
      app.get('/v1/projects/:id/badges', (c) => c.json({ badges: store.badges(ctx.projects.get(c.req.param('id')).id) } satisfies ProjectBadges))
      app.put('/v1/projects/:id/badges', async (c) => {
        const { id } = ctx.projects.get(c.req.param('id'))
        const badges = parseBadges(await c.req.json())
        store.write(id, badges)
        ctx.events.publish('badges:changed', { projectId: id } satisfies BadgesChanged)
        return c.json({ badges } satisfies ProjectBadges)
      })
      app.get('/v1/worktrees/:id/badges/:badge/state', async (c) => {
        const { worktree, badge } = find(ctx, store, c.req.param('id'), c.req.param('badge'))
        const context = badgeContext(ctx.projects.get(worktree.projectId), worktree)
        const state = await once(`${worktree.id}/${badge.id}`, () => badgeState(badge, context, worktree, runner))
        return c.json(state satisfies BadgeState)
      })
      app.post('/v1/worktrees/:id/badges/:badge/actions/:action', async (c) => {
        const { worktree, badge } = find(ctx, store, c.req.param('id'), c.req.param('badge'))
        const action = badge.actions.find((each) => each.id === c.req.param('action'))
        if (!action) throw notFound('Action')
        const context = badgeContext(ctx.projects.get(worktree.projectId), worktree)
        const result = await once(`${worktree.id}/${badge.id}/${action.id}`, () => runBadgeAction(badge, action, context, worktree, runner))
        return c.json(result satisfies BadgeActionResult)
      })
    },
  }
}

/** A live worktree and one of its project's badges, by id. */
function find(ctx: ServiceContext, store: BadgeStore, worktreeId: string, badgeId: string): { worktree: Worktree; badge: Badge } {
  const worktree = ctx.worktrees.get(worktreeId)
  if (!isLive(worktree)) throw conflict('worktree_unavailable', 'That worktree is archived or still being created.')
  const badge = store.badges(worktree.projectId).find((each) => each.id === badgeId)
  if (!badge) throw notFound('Badge')
  return { worktree, badge }
}
