import { join } from 'node:path'
import type { PullRequest, Worktree } from '@gouda/protocol/domain.ts'
import type { ContextSection } from '@gouda/plugin-agents/server/context.ts'
import type { LineRange } from '@gouda/plugin-editor/contract/markers.ts'
import type { LineMarkerProvider } from '@gouda/plugin-editor/server/plugin.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { Check, DevicePoll } from '../contract.ts'
import { AccountStore } from './account.ts'
import { GitHubClient, GitHubUnauthorized } from './client.ts'
import { BlobStore } from './blobs.ts'
import { checkStates, failingChecks, type CheckStates } from './checks.ts'
import { pullRequestSection, type ContextPull } from './context.ts'
import { openGitHubDatabase } from './db.ts'
import { pullRequestRanges, type PullPatch } from './line-markers.ts'
import { PrMirror } from './mirror.ts'
import { filesResource, PullService } from './pulls.ts'
import { actionsRoutes, pullRoutes, repoRoutes } from './routes.ts'
import { discoveredPull, linkPulls, PrLinks } from './pr-sync.ts'

const DEFAULT_CLIENT_ID = 'Ov23liRC5Y5yDF7BTSeg'
const SYNC_INTERVAL_MS = 3 * 60_000

export type GitHubPluginOptions = {
  apiBase?: string
  webBase?: string
  clientId?: string
  /** 0 turns off the background sync, for tests. */
  syncIntervalMs?: number
  /** The clock pull freshness is judged by, for tests. */
  now?: () => number
}

export type GitHubPlugin = ServerPlugin & {
  /** The worktree's pull request, as a section of what Claude is told. */
  contextSection: ContextSection
  /** The lines of a worktree's file that its pull request changes, as Editor gutter markers. */
  lineMarkers: LineMarkerProvider
  /** The worktree's pull request checks, read fresh from GitHub: '' when all are green, a line per
   *  check that isn't, or null when there is no pull request or it has no checks. */
  failingChecks(worktreeId: string): Promise<string | null>
  /** The same checks, read fresh, with those that finished red apart from those still running, or
   *  null when there is no pull request or it has no checks. */
  checkStates(worktreeId: string): Promise<CheckStates | null>
}

export function githubPlugin(options: GitHubPluginOptions = {}): GitHubPlugin {
  let pullFor: ((worktree: Worktree) => ContextPull | null) | null = null
  let markersFor: ((worktree: Worktree, path: string) => Promise<LineRange[]>) | null = null
  let checksFor: ((worktreeId: string) => Promise<Check[] | null>) | null = null
  return {
    id: 'github',
    contextSection: pullRequestSection((worktree) => pullFor?.(worktree) ?? null),
    lineMarkers: { kind: 'pull-request', ranges: async (worktree, path) => (await markersFor?.(worktree, path)) ?? [] },
    failingChecks: async (worktreeId) => failingChecks((await checksFor?.(worktreeId)) ?? []),
    checkStates: async (worktreeId) => checkStates((await checksFor?.(worktreeId)) ?? []),
    init(ctx) {
      const client = new GitHubClient({
        apiBase: options.apiBase ?? 'https://api.github.com',
        webBase: options.webBase ?? 'https://github.com',
        clientId: options.clientId ?? ctx.env.GITHUB_CLIENT_ID ?? DEFAULT_CLIENT_ID,
      })
      const db = openGitHubDatabase(ctx.dataDir)
      const accounts = new AccountStore(db, ctx.dataKey)
      const mirror = new PrMirror(db)
      const pulls = new PullService({ client, accounts, mirror, blobs: new BlobStore(join(ctx.dataDir, 'github-blobs')), events: ctx.events, now: options.now ?? Date.now })
      const links = new PrLinks(ctx)
      const linked = (worktree: Worktree) => {
        const link = links.all()[worktree.id]
        const repo = ctx.projects.get(worktree.projectId).githubRepo?.toLowerCase()
        return link && repo ? { link, repo } : null
      }
      pullFor = (worktree) => {
        const found = linked(worktree)
        if (!found) return null
        const { link, repo } = found
        const pull = mirror.read(repo, link.number)?.pull
        return {
          number: link.number,
          title: pull?.title ?? link.title,
          state: pull ? (pull.draft && pull.state === 'open' ? 'draft' : pull.state) : link.state,
          branch: pull?.headRef ?? link.headBranch,
          body: pull?.body ?? null,
          files: mirror.files(repo, link.number, filesResource(repo, link.number))?.files.map((file) => file.path) ?? [],
        }
      }
      const patchFor = async (worktree: Worktree, path: string): Promise<PullPatch | null> => {
        const found = linked(worktree)
        if (!found) return null
        const { link, repo } = found
        const [detail, files] = await Promise.all([pulls.detail(repo, link.number), pulls.files(repo, link.number)])
        return { headSha: detail.pull?.headSha ?? null, patch: files.files.find((file) => file.path === path)?.patch ?? null }
      }
      markersFor = async (worktree, path) => pullRequestRanges(ctx.git, worktree, path, await patchFor(worktree, path))
      checksFor = async (worktreeId) => {
        let found: ReturnType<typeof linked>
        try {
          found = linked(ctx.worktrees.get(worktreeId))
        } catch {
          return null
        }
        if (!found) return null
        const { link, repo } = found
        // A policy is only as good as its read, so GitHub is asked again; the mirror answers when it can't be reached.
        const detail = await pulls.detail(repo, link.number, { force: true }).catch(() => mirror.read(repo, link.number))
        return detail?.checks ?? null
      }
      const announce = () => ctx.events.publish('github:account', accounts.account())

      const disconnect = () => {
        accounts.clear()
        links.replace({})
        announce()
      }

      let syncing: Promise<void> | null = null
      const sync = () => (syncing ??= (async () => {
        try {
          const token = await accounts.token()
          if (!token) return links.replace({})
          await client.user(token)
          const projects = ctx.projects.list().filter((p) => p.githubRepo)
          const next: Record<string, PullRequest> = {}
          for (const project of projects) {
            const worktrees = ctx.worktrees.list(project.id)
            try {
              Object.assign(next, linkPulls(worktrees, await client.pulls(token, project.githubRepo!), project.githubRepo!))
            } catch (error) {
              if (error instanceof GitHubUnauthorized) throw error
              const previous = links.all()
              for (const worktree of worktrees) if (previous[worktree.id]) next[worktree.id] = previous[worktree.id]!
            }
          }
          links.replace(next)
        } catch (error) {
          if (error instanceof GitHubUnauthorized) disconnect()
        } finally {
          syncing = null
        }
      })())

      const interval = options.syncIntervalMs ?? SYNC_INTERVAL_MS
      const timer = interval > 0 ? setInterval(() => void sync(), interval) : null
      if (interval > 0) void sync()
      const discover = async (worktreeId: string) => {
        const worktree = ctx.worktrees.get(worktreeId)
        const repo = ctx.projects.get(worktree.projectId).githubRepo
        if (!repo || worktree.archivedAt != null || links.all()[worktreeId]) return
        const token = await accounts.token()
        if (!token) return
        const pr = discoveredPull(await client.openPullsFor(token, repo, worktree.branch), repo, worktree.branch)
        if (pr && !links.all()[worktreeId] && ctx.worktrees.get(worktreeId).branch === worktree.branch) links.link(worktreeId, pr)
      }
      const discovering = new Set<Promise<void>>()
      const sessionWorktrees = new Map<string, string>()
      const offWorktrees = ctx.events.subscribe((channel, payload) => {
        if (channel === 'projects:changed' || channel === 'worktrees:changed') scheduleRelink()
        if (channel === 'agents:session') {
          const session = payload as { id: string; worktreeId: string }
          sessionWorktrees.set(session.id, session.worktreeId)
        }
        if (channel === 'agents:event') {
          const record = payload as { sessionId: string; event: { type: string } }
          const worktreeId = sessionWorktrees.get(record.sessionId)
          if (record.event.type !== 'turn_completed' || !worktreeId) return
          const work = discover(worktreeId).catch(() => {}).finally(() => discovering.delete(work))
          discovering.add(work)
        }
      })
      let relink: ReturnType<typeof setTimeout> | null = null
      const scheduleRelink = () => {
        if (relink || interval === 0) return
        relink = setTimeout(() => {
          relink = null
          void sync()
        }, 2_000)
      }
      ctx.onClose(async () => {
        if (timer) clearInterval(timer)
        if (relink) clearTimeout(relink)
        offWorktrees()
        await Promise.all([syncing, ...discovering, pulls.drain()])
        pullFor = null
        markersFor = null
        checksFor = null
        db.close()
      })

      const { app } = ctx
      app.get('/v1/github/account', (c) => c.json(accounts.account()))
      app.delete('/v1/github/account', (c) => {
        disconnect()
        return c.body(null, 204)
      })
      app.post('/v1/github/device/start', async (c) => c.json(await client.startDevice()))
      app.post('/v1/github/device/poll', async (c) => {
        const { deviceCode } = (await c.req.json().catch(() => ({}))) as { deviceCode?: unknown }
        if (typeof deviceCode !== 'string' || !deviceCode) return c.json({ error: 'bad_request', message: 'deviceCode is required.' }, 400)
        const result = await client.pollDevice(deviceCode)
        if (result.status !== 'token') return c.json(result satisfies DevicePoll)
        await accounts.save(result.token, await client.user(result.token))
        announce()
        void sync()
        return c.json({ status: 'connected', account: accounts.account() } satisfies DevicePoll)
      })
      app.post('/v1/github/sync', async (c) => {
        await syncing
        await sync()
        return c.body(null, 204)
      })
      app.get('/v1/github/prs', (c) => c.json(links.all()))
      pullRoutes(ctx, pulls)
      actionsRoutes(ctx, pulls)
      repoRoutes(ctx, pulls)
    },
  }
}
