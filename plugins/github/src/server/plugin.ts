import { join } from 'node:path'
import { isLive, needsPush, type Worktree, type WorktreeFollowed } from '@gouda/protocol/domain.ts'
import type { ContextSection } from '@gouda/plugin-agents/server/context.ts'
import type { LineRange } from '@gouda/plugin-editor/contract/markers.ts'
import type { LineMarkerProvider } from '@gouda/plugin-editor/server/plugin.ts'
import { conflict, HttpError } from '@gouda/server/http.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { WorkflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import type { AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import type { WorktreeBusy } from '@gouda/plugin-changes/server/guards.ts'
import type { CreatePullInput, DevicePoll, OpenedPull, ParentRemote, PullDetail, PullFiles, PullView, PullWorktrees, StackCandidate, StackMeasureRun, StackMeasureSettings } from '../contract.ts'
import { AccountStore } from './account.ts'
import { GitHubClient, GitHubUnauthorized, type RepoPull } from './client.ts'
import { BlobStore } from './blobs.ts'
import { checkStates, settledChecks, type CheckStates } from './checks.ts'
import { PullWatcher, type PullReading } from './pull-watch.ts'
import { checkoutPull, pullWorktree, type CheckoutOptions } from './checkout.ts'
import { announceReview, openPull } from './open-pull.ts'
import { createWorktreePull, pullBase, pullCandidate, type WorktreePullDeps } from './create-pull.ts'
import { pullRequestSection, type ContextPull } from './context.ts'
import { openGitHubDatabase } from './db.ts'
import { Guides, type GuideTurns } from './guide/guides.ts'
import { guideRoutes } from './guide/routes.ts'
import { GUIDE_KIND, guideStep } from './guide/step.ts'
import { noGitHubRepo } from './errors.ts'
import { pullRequestRanges, type PullPatch } from './line-markers.ts'
import { MergeSettingsCache } from './merge-settings.ts'
import { parentRemote } from './parent-remote.ts'
import { PrMirror } from './mirror.ts'
import { listQuery, PullLists } from './pull-list.ts'
import { MyReviews } from './reviews.ts'
import { PendingComments } from './pending.ts'
import { filesResource, PullService, type WorktreePull } from './pulls.ts'
import { actionsRoutes, bodyOf, pullRoutes, repoRoutes } from './routes.ts'
import { discoveredPull, linkPulls, lookUpPulls, PrLinks, pullRequestRef, pushRepos, remoteRepos } from './pr-sync.ts'
import { pullChain, type ChainPull } from './pull-chain.ts'
import { StackMeasure, type BadgeLinks } from './stack-measure.ts'
import { ghStack, StackOps, type GhStack } from './stack-ops.ts'
import { StackWatch } from './stacks.ts'
import { PullViews } from './views.ts'
import { stackTools, type StackAccess } from './stack-tools.ts'
import { pullRequestTools, type PullTarget } from './tools.ts'
import { PullWrites } from './writes.ts'

const DEFAULT_CLIENT_ID = 'Ov23liRC5Y5yDF7BTSeg'
const SYNC_INTERVAL_MS = 3 * 60_000
const RECHECK_MS = 30_000
const CHECKS_WATCH_MS = 60_000
const STACKS_WATCH_MS = 5_000
const MEASURE_SAMPLE_MS = 2 * 60_000

export type GitHubPluginOptions = {
  apiBase?: string
  webBase?: string
  clientId?: string
  /** 0 turns off the background sync, for tests. */
  syncIntervalMs?: number
  /** How long after GitHub first turns down the token it's asked again, before Gouda signs out. */
  recheckMs?: number
  /** The clock pull freshness is judged by, for tests. */
  now?: () => number
  /** How often a watched worktree's pull request checks are read. */
  checksWatchMs?: number
  /** How often each project's `gh stack` file is looked at for changes. */
  stacksWatchMs?: number
  /** Runs `gh stack`, replaced in tests. */
  ghStack?: GhStack
  /** What can be working in a worktree, which a stack action asks of each worktree it touches. Asked when it runs, so it can name plugins made later. */
  busy?: () => WorktreeBusy[]
  /** The title bar badges, whose links Measure across the stack can run against. */
  badges?: BadgeLinks
  /** How long one sample of Measure across the stack may run. */
  measureSampleMs?: number
  /** Claude's turns, which write review guides. Asked when one is written, so it can name a plugin made later. */
  turns?: () => GuideTurns | null
}

export type GitHubPlugin = ServerPlugin & PullWorktrees & {
  /** The worktree's pull request, as a section of what Claude is told. */
  contextSection: ContextSection
  /** The lines of a worktree's file that its pull request changes, as Editor gutter markers. */
  lineMarkers: LineMarkerProvider
  /** Claude's tools for reading the worktree's pull request. */
  agentTools: AgentTool[]
  /** The worktree's pull request checks, read fresh from GitHub, or null when it has no pull request. */
  checkStates(worktreeId: string): Promise<CheckStates | null>
  /**
   * Reads the worktree's pull request every so often, and publishes `github:checks-settled` when its head
   * commit's checks have all finished, and `github:pr-conflicted` when it conflicts with its base. Goes on until
   * every watcher has stopped. Returns the way to stop.
   */
  watchPull(worktreeId: string): () => void
  /** Hears each read of the watched pull requests before it happens, so a watcher can change what it watches first. Returns the way to stop. */
  onPullPoll(listener: () => void): () => void
  /** The title and description, as written, of the worktree's pull request, as Gouda last read it, or null when it has none. */
  pullText(worktreeId: string): { title: string; body: string | null } | null
  /** Adds the step kind that writes a pull request's review guide to workflows. */
  offerSteps(workflows: Pick<WorkflowsPlugin, 'register'>): void
}

/** Published when what `pullText` answers may have changed: a worktree's pull request, or a pull request read again. */
export const PULL_TEXT_CHANNELS = ['github:prs', 'github:pr-synced']

/** What the plugin reads and writes with while it runs. Reads answer as if nothing is linked before it starts and once it stops. */
type Started = {
  writes: PullWrites
  mirror: PrMirror
  creating: WorktreePullDeps
  pullFor(worktree: Worktree): ContextPull | null
  pullText(worktreeId: string): { title: string; body: string | null } | null
  markersFor(worktree: Worktree, path: string): Promise<LineRange[]>
  detailFor(target: PullTarget, options?: { force?: boolean }): Promise<WorktreePull<PullDetail> | null>
  mirroredFor(target: PullTarget): WorktreePull<PullDetail> | null
  mergeSettings: MergeSettingsCache
  filesFor(target: PullTarget): Promise<WorktreePull<PullFiles> | null>
  stacks: StackAccess
}

export function githubPlugin(options: GitHubPluginOptions = {}): GitHubPlugin {
  let started: Started | null = null
  let guides: Guides | null = null
  const live = () => {
    if (!started) throw new Error('The github plugin has not started.')
    return started
  }
  // A trigger and a step can ask for the same pull request's worktree at once, and only one may check it out.
  const checkingOut = new Map<string, Promise<{ worktree: Worktree; created: boolean }>>()
  const pullWorktreeOnce = (projectId: string, number: number, checkout: CheckoutOptions = {}) => {
    const key = `${projectId}#${number}`
    const running = checkingOut.get(key)
    if (running) return running
    const task = pullWorktree(live().creating, projectId, number, checkout).finally(() => checkingOut.delete(key))
    checkingOut.set(key, task)
    return task
  }
  const pullDetail = async (target: PullTarget) => (await started?.detailFor(target)) ?? null
  const pullFiles = async (target: PullTarget) => (await started?.filesFor(target)) ?? null
  const pullWatcher = new PullWatcher({
    intervalMs: options.checksWatchMs ?? CHECKS_WATCH_MS,
    read: async (worktreeId): Promise<PullReading | null> => {
      const detail = await pullDetail({ worktreeId })
      const pull = detail?.pull
      if (!detail || !pull?.headSha) return null
      const settled = settledChecks(detail.checks)
      const pr = pullRequestRef({
        number: detail.number, title: pull.title, url: detail.url, base: pull.baseRef, head: pull.headRef, headSha: pull.headSha,
        author: pull.author, draft: pull.draft, labels: detail.labels.map((label) => label.name),
      })
      return {
        settled: settled ? { worktreeId, pr, headSha: pull.headSha, ...settled } : null,
        conflicted: pull.mergeable === 'CONFLICTING' ? { worktreeId, pr, headSha: pull.headSha } : null,
      }
    },
  })
  return {
    id: 'github',
    contextSection: pullRequestSection((worktree) => started?.pullFor(worktree) ?? null),
    lineMarkers: { kind: 'pull-request', ranges: async (worktree, path) => (await started?.markersFor(worktree, path)) ?? [] },
    agentTools: [...pullRequestTools({
      pullDetail,
      pullFiles,
      lastRead: async (target) => (await started?.detailFor(target, { force: false })) ?? null,
      mirrored: (target) => started?.mirroredFor(target) ?? null,
      mergeSettings: (repo) => live().mergeSettings.get(repo),
      heldMergeSettings: (repo) => started?.mergeSettings.held(repo) ?? null,
      writes: () => live().writes,
      createPull: (worktreeId, input) => createWorktreePull(live().creating, worktreeId, input),
      defaultBase: (worktreeId) => pullBase(live().creating.ctx, worktreeId),
      head: (worktreeId) => {
        const { ctx } = live().creating
        const status = ctx.gitStatus.latest(worktreeId)
        return { branch: status?.branch ?? ctx.worktrees.get(worktreeId).branch, remote: status?.remote ?? 'origin', needsPush: !status || needsPush(status) }
      },
      threadPlace: (threadId) => started?.mirror.threadPlace(threadId) ?? null,
    }), ...stackTools(() => live().stacks)],
    pullText: (worktreeId) => started?.pullText(worktreeId) ?? null,
    offerSteps: (workflows) => workflows.register(GUIDE_KIND, guideStep(() => guides)),
    checkStates: async (worktreeId) => {
      const pull = await pullDetail({ worktreeId }).catch((error: unknown) => {
        if (error instanceof HttpError && error.code === 'pull_not_found') return null
        throw error
      })
      return pull ? checkStates(pull.checks, pull.pull?.headSha ?? null) : null
    },
    pullWorktree: (projectId, number) => pullWorktreeOnce(projectId, number),
    watchPull: (worktreeId) => pullWatcher.watch(worktreeId),
    onPullPoll: (listener) => pullWatcher.onPoll(listener),
    init(ctx) {
      const now = options.now ?? Date.now
      const client = new GitHubClient({
        apiBase: options.apiBase ?? 'https://api.github.com',
        webBase: options.webBase ?? 'https://github.com',
        clientId: options.clientId ?? ctx.env.GITHUB_CLIENT_ID ?? DEFAULT_CLIENT_ID,
      })
      const db = openGitHubDatabase(ctx.dataDir)
      const accounts = new AccountStore(db, ctx.dataKey)
      const mirror = new PrMirror(db)
      const pulls = new PullService({ client, accounts, mirror, blobs: new BlobStore(join(ctx.dataDir, 'github-blobs')), events: ctx.events, now })
      const links = new PrLinks(ctx, () => accounts.login(), db)
      const stacks = new StackWatch({
        projects: ctx.projects,
        git: ctx.git,
        events: ctx.events,
        intervalMs: options.stacksWatchMs ?? STACKS_WATCH_MS,
        openPulls: (project) => (project.githubRepo ? lists.openByHead(project.githubRepo) : new Map()),
        gather: (project, folder): Promise<void> => stackOps.gather(project.id, folder),
      })
      const measure = new StackMeasure({
        ...ctx,
        db,
        place: (worktreeId) => stackOps.place(worktreeId),
        badges: options.badges,
        sampleTimeoutMs: options.measureSampleMs ?? MEASURE_SAMPLE_MS,
        now,
      })
      ctx.onRemoveProject((project) => {
        db.run('DELETE FROM stack_measure_settings WHERE project_id = ?', project.id)
        db.run('DELETE FROM stack_measure_runs WHERE project_id = ?', project.id)
      })
      const stackOps = new StackOps({
        ...ctx,
        stacks: (projectId) => stacks.all()[projectId] ?? [],
        run: options.ghStack ?? ghStack(ctx.env),
        busy: options.busy ?? (() => []),
        reread: () => stacks.read(),
      })
      const lists = new PullLists({
        client,
        db,
        events: ctx.events,
        token: () => pulls.token(),
        login: () => accounts.login(),
        now,
      })
      const creating: WorktreePullDeps = { ctx, client, token: () => pulls.token(), links }
      const linked = (worktree: Worktree) => {
        const link = links.all()[worktree.id]
        const repo = ctx.projects.get(worktree.projectId).githubRepo?.toLowerCase()
        return link && repo ? { link, repo } : null
      }
      const pullFor = (worktree: Worktree): ContextPull | null => {
        const found = linked(worktree)
        if (!found) return null
        const { link, repo } = found
        const pull = mirror.read(repo, link.number)?.pull
        return {
          number: link.number,
          title: pull?.title ?? link.title,
          state: pull ? (pull.draft && pull.state === 'open' ? 'draft' : pull.state) : link.state,
          branch: pull?.headRef ?? link.headBranch,
          body: pull?.bodyHtml ?? null,
          files: mirror.files(repo, link.number, filesResource(repo, link.number))?.files.map((file) => file.path) ?? [],
        }
      }
      const pullText = (worktreeId: string) => {
        const found = linked(ctx.worktrees.get(worktreeId))
        if (!found) return null
        return mirror.text(found.repo, found.link.number) ?? { title: found.link.title, body: null }
      }
      const patchFor = async (worktree: Worktree, path: string): Promise<PullPatch | null> => {
        const found = linked(worktree)
        if (!found) return null
        const { link, repo } = found
        const [detail, files] = await Promise.all([pulls.detail(repo, link.number), pulls.files(repo, link.number)])
        return { headSha: detail.pull?.headSha ?? null, patch: files.files.find((file) => file.path === path)?.patch ?? null }
      }
      const markersFor = async (worktree: Worktree, path: string) => pullRequestRanges(ctx.git, worktree, path, await patchFor(worktree, path))
      const linkedTo = (worktreeId: string) => {
        try {
          return linked(ctx.worktrees.get(worktreeId))
        } catch {
          return null
        }
      }
      const webBase = options.webBase ?? 'https://github.com'
      /** The pull request a target names: the worktree's own, or another on the stack its branch is on, refused when it isn't. */
      const pullOf = ({ worktreeId, pr }: PullTarget): { repo: string; number: number; url: string } | null => {
        const found = linkedTo(worktreeId)
        if (pr == null || pr === found?.link.number) return found && { repo: found.repo, number: found.link.number, url: found.link.url }
        const worktree = ctx.worktrees.get(worktreeId)
        const repo = ctx.projects.get(worktree.projectId).githubRepo?.toLowerCase()
        const stack = (stacks.all()[worktree.projectId] ?? []).find((s) => s.members.some((member) => !member.merged && member.branch === worktree.branch))
        if (!repo || !stack?.members.some((member) => member.pr === pr)) {
          throw new HttpError(404, 'not_on_stack', `#${pr} isn't on this worktree's gh stack. stack_overview lists the pull requests that are.`)
        }
        return { repo, number: pr, url: `${webBase}/${repo}/pull/${pr}` }
      }
      const detailFor = async (target: PullTarget, { force = true } = {}): Promise<WorktreePull<PullDetail> | null> => {
        const found = pullOf(target)
        // A policy or Claude is only as good as its read, so GitHub is asked again, and a read that fails says so.
        return found && { ...(await pulls.detail(found.repo, found.number, { force })), ...found }
      }
      const mirroredFor = (target: PullTarget): WorktreePull<PullDetail> | null => {
        try {
          const found = pullOf(target)
          const detail = found && mirror.read(found.repo, found.number)
          return found && detail ? { ...detail, ...found } : null
        } catch {
          return null
        }
      }
      const filesFor = async (target: PullTarget): Promise<WorktreePull<PullFiles> | null> => {
        const found = pullOf(target)
        return found && { ...(await pulls.files(found.repo, found.number, { force: true })), ...found }
      }
      const stackAccess: StackAccess = {
        place: (worktreeId) => stackOps.place(worktreeId),
        layers: (worktree, stack) => stackOps.layers(worktree, stack),
        pull: async (worktree, number) => {
          const repo = ctx.projects.get(worktree.projectId).githubRepo?.toLowerCase()
          return repo ? pulls.detail(repo, number).catch(() => null) : null
        },
        commit: (worktreeId, request, opts) => stackOps.commit(worktreeId, request, opts),
        push: (worktreeId) => stackOps.push(worktreeId),
        measure: (worktreeId, samples) => measure.measure(worktreeId, { samples }),
      }
      const writes = new PullWrites(pulls, links)
      const mergeSettings = new MergeSettingsCache(pulls, () => accounts.login(), now)
      started = { writes, mirror, creating, pullFor, pullText, markersFor, detailFor, mirroredFor, filesFor, mergeSettings, stacks: stackAccess }
      const guideWriter = new Guides({
        db,
        git: ctx.git,
        events: ctx.events,
        pathOf: (worktreeId) => ctx.worktrees.get(worktreeId).path,
        pullOf: async (worktreeId, fresh) => {
          const detail = fresh ? await detailFor({ worktreeId }, { force: false }).catch(() => mirroredFor({ worktreeId })) : mirroredFor({ worktreeId })
          const baseRef = detail?.pull?.baseRef
          if (!detail || !baseRef) return null
          const { baseRemote } = ctx.projects.get(ctx.worktrees.get(worktreeId).projectId)
          return { number: detail.number, baseRef, remote: baseRemote, headSha: detail.pull?.headSha ?? null }
        },
        turns: () => options.turns?.() ?? null,
      })
      guides = guideWriter
      ctx.onDelete((worktree) => guideWriter.forget(worktree.id))
      const announce = () => ctx.events.publish('github:account', accounts.account())

      const disconnect = () => {
        accounts.clear()
        announce()
      }
      /** How many syncs in a row GitHub has turned the token down for. */
      let rejected = 0
      let recheck: ReturnType<typeof setTimeout> | null = null
      let closing = false

      const reviews = new MyReviews()
      let syncing: Promise<void> | null = null
      const sync = () => (syncing ??= (async () => {
        try {
          const token = await accounts.token()
          if (!token) return
          await client.user(token)
          rejected = 0
          const next: Record<string, RepoPull> = {}
          const looked = new Map<string, string>()
          const unknown = new Set<string>()
          const read = new Set<string>()
          for (const project of ctx.projects.list()) {
            const worktrees = ctx.worktrees.list(project.id)
            for (const worktree of worktrees) read.add(worktree.id)
            const repo = project.githubRepo
            if (!repo) continue
            const branches = worktrees.filter((w) => w.archivedAt == null).map((w) => w.branch)
            let heads: Map<string, string | null> | null = null
            try {
              heads = await pushRepos(ctx.git, project, branches)
              Object.assign(next, linkPulls(worktrees, await lists.refresh(repo), repo, heads))
              for (const worktree of worktrees) looked.set(worktree.id, worktree.branch)
            } catch (error) {
              if (error instanceof GitHubUnauthorized) throw error
              if (error instanceof HttpError && error.code === 'reauth') throw new GitHubUnauthorized(error.message)
              // A busy repo's list can take GitHub longer than it allows, so each worktree is looked up on its own.
              heads ??= await pushRepos(ctx.git, project, branches).catch(() => null)
              const found = heads
                ? await lookUpPulls(worktrees, repo, heads, { pull: (number) => client.pull(token, repo, number), openFor: (branch, head) => client.openPullsFor(token, repo, branch, head) })
                : { linked: {}, looked: new Set<string>() }
              Object.assign(next, found.linked)
              const previous = links.pulls()
              for (const worktree of worktrees) {
                if (found.looked.has(worktree.id)) looked.set(worktree.id, worktree.branch)
                else {
                  unknown.add(worktree.id)
                  if (previous[worktree.id]) next[worktree.id] = previous[worktree.id]!
                }
              }
            }
          }
          const login = accounts.login()
          links.replace(login ? await reviews.annotate(next, login, (repo, number) => client.reviews(token, repo, number)) : next, { looked, unknown, read })
          void stackOps.syncMerged(async (repo, number) => (await client.pull(token, repo, number)).state === 'merged')
        } catch (error) {
          if (error instanceof GitHubUnauthorized) turnedDown()
        } finally {
          syncing = null
        }
      })())
      const turnedDown = () => {
        rejected += 1
        if (rejected >= 2) {
          rejected = 0
          accounts.signOut(now())
          announce()
          return
        }
        if (interval === 0 || recheck || closing) return
        recheck = setTimeout(() => {
          recheck = null
          void sync()
        }, options.recheckMs ?? RECHECK_MS)
      }

      const interval = options.syncIntervalMs ?? SYNC_INTERVAL_MS
      const timer = interval > 0 ? setInterval(() => void sync(), interval) : null
      if (interval > 0) void sync()
      const discover = async (worktreeId: string) => {
        const worktree = ctx.worktrees.get(worktreeId)
        const project = ctx.projects.get(worktree.projectId)
        const repo = project.githubRepo
        if (!repo || worktree.archivedAt != null || links.all()[worktreeId]) return
        const token = await accounts.token()
        const head = (await pushRepos(ctx.git, project, [worktree.branch])).get(worktree.branch)
        if (!token || !head) return
        const pr = discoveredPull(await client.openPullsFor(token, repo, worktree.branch, head), repo, worktree.branch, head)
        if (pr && !links.all()[worktreeId] && ctx.worktrees.get(worktreeId).branch === worktree.branch) links.link(worktreeId, pr)
      }
      const discovering = new Set<Promise<void>>()
      const sessionWorktrees = new Map<string, string>()
      const offWorktrees = ctx.events.subscribe((channel, payload) => {
        if (channel === 'projects:changed' || channel === 'worktrees:changed') scheduleRelink()
        if (channel === 'projects:changed') void stacks.read()
        if (channel === 'worktrees:followed') {
          const { worktreeId, branch } = payload as WorktreeFollowed
          links.followed(worktreeId, branch)
        }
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
      pullWatcher.start(ctx.events)
      stacks.start()
      ctx.onClose(async () => {
        closing = true
        await guides?.close()
        guides = null
        await pullWatcher.stop()
        await stacks.stop()
        await stackOps.drain()
        await measure.drain()
        if (timer) clearInterval(timer)
        if (relink) clearTimeout(relink)
        if (recheck) clearTimeout(recheck)
        offWorktrees()
        await Promise.all([syncing, ...discovering, pulls.drain(), lists.drain()])
        started = null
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
        rejected = 0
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
      app.get('/v1/github/stacks', (c) => c.json(stacks.all()))
      const views = new PullViews(db, ctx.events)
      app.get('/v1/github/views', (c) => c.json(views.list() satisfies PullView[]))
      app.put('/v1/github/views', async (c) => c.json(views.save(await bodyOf(c)) satisfies PullView[]))
      /**
       * The chain of open pull requests the worktree's builds on, when it's on no stack and nothing builds on it. Gouda's
       * list of the repo's open pull requests answers each link it has, and GitHub the rest.
       */
      const stackCandidate = async (worktreeId: string): Promise<StackCandidate | null> => {
        const worktree = ctx.worktrees.get(worktreeId)
        const project = ctx.projects.get(worktree.projectId)
        const repo = project.githubRepo
        const onStack = (stacks.all()[project.id] ?? []).some((stack) => stack.members.some((member) => !member.merged && member.branch === worktree.branch))
        if (!repo || !isLive(worktree) || onStack) return null
        const open = lists.openByHead(repo)
        if ([...open.values()].some((pull) => pull.baseRef === worktree.branch)) return null
        const token = await accounts.token()
        const from = async (branch: string): Promise<ChainPull | null> => {
          const listed = open.get(branch)
          if (listed) return { number: listed.number, title: listed.title, branch, base: listed.baseRef }
          if (!token) return null
          const [found] = await client.openPullsFor(token, repo, branch)
          return found ? { number: found.number, title: found.title, branch, base: found.baseBranch } : null
        }
        const top = await from(worktree.branch)
        return top ? pullChain(top, from, project.defaultBranch) : null
      }
      app.get('/v1/worktrees/:id/stack/candidate', async (c) => c.json((await stackCandidate(c.req.param('id'))) satisfies StackCandidate | null))
      app.post('/v1/worktrees/:id/stack/adopt', async (c) => {
        const candidate = await stackCandidate(c.req.param('id'))
        if (!candidate) throw conflict('no_chain', "This worktree's pull request doesn't build on another open one, or is already on a stack.")
        return c.json(await stackOps.adopt(c.req.param('id'), candidate))
      })
      app.post('/v1/worktrees/:id/stack/commit', async (c) => c.json(await stackOps.commit(c.req.param('id'), await bodyOf(c))))
      app.post('/v1/worktrees/:id/stack/push', async (c) => c.json(await stackOps.push(c.req.param('id'))))
      app.post('/v1/worktrees/:id/stack/sync', async (c) => c.json(await stackOps.sync(c.req.param('id'))))
      app.get('/v1/projects/:id/stack-measure', (c) => c.json(measure.settings(ctx.projects.get(c.req.param('id')).id) satisfies StackMeasureSettings))
      app.put('/v1/projects/:id/stack-measure', async (c) => c.json(measure.saveSettings(ctx.projects.get(c.req.param('id')).id, await bodyOf(c)) satisfies StackMeasureSettings))
      app.get('/v1/worktrees/:id/stack/measures', (c) => c.json(measure.runs(c.req.param('id')) satisfies StackMeasureRun[]))
      app.post('/v1/worktrees/:id/stack/measure', async (c) => c.json((await measure.start(c.req.param('id'))) satisfies StackMeasureRun))
      app.post('/v1/worktrees/:id/stack/measure/stop', (c) => {
        measure.stop(c.req.param('id'))
        return c.body(null, 204)
      })
      app.get('/v1/projects/:id/pulls', async (c) => {
        const project = ctx.projects.get(c.req.param('id'))
        if (!project.githubRepo) throw noGitHubRepo()
        const own = await remoteRepos(ctx.git, project)
        return c.json(await lists.page(project.githubRepo, ctx.worktrees.list(project.id), own, listQuery((name) => c.req.query(name))))
      })
      app.get('/v1/projects/:id/parent-remote', async (c) => c.json({ remote: await parentRemote(ctx, client, await accounts.token(), c.req.param('id')) } satisfies ParentRemote))
      app.post('/v1/projects/:id/pulls/:number/checkout', async (c) => {
        const worktree = await checkoutPull(creating, c.req.param('id'), Number(c.req.param('number')))
        announceReview({ ctx, links }, worktree)
        return c.json(worktree, 201)
      })
      app.post('/v1/github/pulls/open', async (c) => c.json((await openPull({ ctx, links, pullWorktree: pullWorktreeOnce }, await bodyOf(c))) satisfies OpenedPull))
      app.get('/v1/worktrees/:id/pull-request/new', async (c) => c.json(await pullCandidate(ctx, c.req.param('id'), c.req.query('base'))))
      app.post('/v1/worktrees/:id/pull-request', async (c) => {
        const input = (await bodyOf(c)) as CreatePullInput
        return c.json(await createWorktreePull(creating, c.req.param('id'), input))
      })
      pullRoutes(ctx, pulls, writes, new PendingComments(db, accounts, now))
      actionsRoutes(ctx, pulls)
      repoRoutes(ctx, pulls, mergeSettings)
      guideRoutes(app, guideWriter)
    },
  }
}
