import { createMemo, For, Show } from 'solid-js'
import { GIT_OPERATION_LABELS, type Project, type ReviewGroup, type SessionState, type SidebarGroup, type Worktree } from '@gouda/protocol/domain.ts'
import { GROUP_ORDER, GROUP_TITLE, groupOf, isReview, REVIEW_GROUP_ORDER, REVIEW_GROUP_TITLE, reviewGroupOf } from '@gouda/core/grouping.ts'
import { EmptyState, IconButton, Button, SegmentedControl, StateDot, StateTag, Icon, UnreadDot } from '@gouda/ui/kit.tsx'
import { useApp, type App } from '../state/app.tsx'
import type { SidebarMode } from '../state/ui.ts'
import { unreadWorktree } from '../state/unread.ts'
import { foldStacks, openMember, openMembers, shownPull, type FoldedStack } from '../state/stacks.ts'
import { canStartSession } from '../state/sessions.ts'
import { isArchiving } from '../state/worktrees.ts'
import { relativeTime } from '../views/time.ts'

/** My Work or Reviews. A project that isn't on GitHub has no reviews, so all of it is the user's own work. */
export const sidebarMode = (app: App, project: Project): SidebarMode => (project.githubRepo ? app.ui.mode : 'mine')

type Group = { id: SidebarGroup | ReviewGroup; title: string; items: Worktree[] }

function grouped<G extends SidebarGroup | ReviewGroup>(worktrees: Worktree[], order: G[], titles: Record<G, string>, groupOf: (worktree: Worktree) => G): Group[] {
  const buckets = new Map<G, Worktree[]>()
  for (const worktree of worktrees) {
    const group = groupOf(worktree)
    buckets.set(group, [...(buckets.get(group) ?? []), worktree])
  }
  return order.filter((g) => buckets.get(g)?.length).map((g) => ({ id: g, title: titles[g], items: buckets.get(g)!.sort((a, b) => a.order - b.order) }))
}

export function Sidebar(props: {
  onNewWorktree(project: Project): void
  onProjectSettings(project: Project): void
  onAddProject(): void
  onWorktreeContextMenu(worktree: Worktree, event: MouseEvent): void
}) {
  const app = useApp()

  const live = () => app.projectWorktrees().filter((w) => w.archivedAt == null)
  const main = () => live().find((w) => w.isPrimary)
  const reviewing = (w: Worktree) => isReview(w, app.data.prs[w.id])
  const own = () => live().filter((w) => !w.isPrimary && !reviewing(w))
  // A stack's worktrees show as one row, for the one highest up it, with the rest listed under it.
  const stacks = createMemo(() => foldStacks(app.stacks(app.project()?.id), own()))
  const holders = createMemo(() => new Map(live().map((w) => [w.branch, w])))
  const mine = createMemo(() =>
    grouped(own().filter((w) => !stacks().tucked.has(w.id)), GROUP_ORDER, GROUP_TITLE, (w) => groupOf(w, app.data.prs[w.id])))
  const reviews = createMemo(() =>
    grouped(live().filter(reviewing), REVIEW_GROUP_ORDER, REVIEW_GROUP_TITLE, (w) => reviewGroupOf(app.data.prs[w.id]!)))
  /** Whether one of the worktrees behind the segment not shown passes `test`. Main is My Work's. */
  const behind = (mode: SidebarMode, test: (w: Worktree) => boolean) =>
    app.ui.mode !== mode && live().some((w) => reviewing(w) === (mode === 'reviews') && test(w))
  const working = (w: Worktree) => app.sessionsFor(w.id).some((s) => s.state === 'running')
  const unread = (w: Worktree) => unreadWorktree(app, w.id)

  const groups = (list: Group[]) => (
    <For each={list}>
      {(group) => (
        <div class="group">
          <div class="group-title"><span>{group.title}</span><span class="rule" /><span>{group.items.length}</span></div>
          <div class="group-rows">
            <For each={group.items}>
              {(worktree) => (
                <>
                  <WorktreeRow worktree={worktree} group={group.id} onContextMenu={(e) => props.onWorktreeContextMenu(worktree, e)} />
                  <Show when={stacks().folded.get(worktree.id)}>
                    {(folded) => <StackMembers folded={folded()} holders={holders()} onContextMenu={props.onWorktreeContextMenu} />}
                  </Show>
                </>
              )}
            </For>
          </div>
        </div>
      )}
    </For>
  )

  return (
    <aside class="sidebar">
      <Show
        when={app.project()}
        fallback={<EmptyState icon="folder" title="No projects yet" body="Add a git repository to start." action={<Button variant="filled" icon="plus" onClick={() => props.onAddProject()}>add project</Button>} />}
      >
        {(project) => (
          <>
            <div class="sidebar-header">
              <div class="sidebar-title">
                <span class="name">{project().name}</span>
                <span class="path" title={project().repoPath}>{tildify(project().repoPath)}</span>
              </div>
              <IconButton icon="settings" title="Project settings" onClick={() => props.onProjectSettings(project())} />
              <IconButton
                icon="square-pen"
                title={sidebarMode(app, project()) === 'reviews' ? 'Review a pull request' : 'New worktree'}
                accent
                onClick={() => props.onNewWorktree(project())}
              />
            </div>
            <Show when={project().githubRepo}>
              <div class="sidebar-segments">
                <SegmentedControl
                  value={app.ui.mode}
                  onChange={(mode) => app.setUi('mode', mode)}
                  options={[
                    { value: 'mine', label: 'My Work', working: behind('mine', working), unread: behind('mine', unread) },
                    { value: 'reviews', label: 'Reviews', working: behind('reviews', working), unread: behind('reviews', unread) },
                  ]}
                />
              </div>
            </Show>
            <div class="sidebar-list">
              <Show
                when={sidebarMode(app, project()) === 'mine'}
                fallback={
                  <Show when={reviews().length} fallback={<EmptyState icon="pr" title="Nothing to review" body="Check out someone else’s pull request with the pencil." />}>
                    {groups(reviews())}
                  </Show>
                }
              >
                <Show when={main()}>
                  {(worktree) => (
                    <div class="group-rows sidebar-main">
                      <WorktreeRow worktree={worktree()} group={null} onContextMenu={(e) => props.onWorktreeContextMenu(worktree(), e)} />
                    </div>
                  )}
                </Show>
                {groups(mine())}
              </Show>
            </div>
          </>
        )}
      </Show>
    </aside>
  )
}

export const tildify = (path: string) => path.replace(/^\/Users\/[^/]+/, '~')

const URGENCY: SessionState[] = ['needs_input', 'error', 'running']

/**
 * Under a stack's row: how many pull requests it has, and, opened, each member bottom first. A member opens in the
 * worktree that has its branch, else as the pull request the stack's row shows.
 */
function StackMembers(props: { folded: FoldedStack; holders: Map<string, Worktree>; onContextMenu(worktree: Worktree, e: MouseEvent): void }) {
  const app = useApp()
  const id = () => props.folded.stack.id
  const open = () => app.ui.openStacks.includes(id())
  const toggle = () => app.setUi('openStacks', open() ? app.ui.openStacks.filter((each) => each !== id()) : [...app.ui.openStacks, id()])
  const members = () => openMembers(props.folded.stack)
  const tuckedState = () => URGENCY.find((state) => props.folded.tucked.some((w) => app.stateOf(w.id) === state)) ?? null
  return (
    <div class="wt-stack">
      <button type="button" class="wt-stack-toggle" aria-expanded={open()} onClick={toggle}>
        <Icon name={open() ? 'chevron-down' : 'chevron-right'} size={11} />
        <span>Stack of {members().length}</span>
        <Show when={!open() && tuckedState()}>{(state) => <StateDot state={state()} />}</Show>
      </button>
      <Show when={open()}>
        <div class="wt-stack-members" role="list" aria-label={`Stack of ${members().length}`}>
          <For each={members()}>
            {(member) => {
              const holder = () => props.holders.get(member.branch)
              const target = () => holder() ?? props.folded.home
              const selected = () => app.worktree()?.id === target().id && shownPull(app, target()) === member.pr
              return (
                <button
                  type="button"
                  role="listitem"
                  class="wt-stack-member"
                  title={member.branch}
                  data-selected={selected() ? '' : undefined}
                  disabled={!holder() && member.pr == null}
                  onClick={() => openMember(app, props.folded, member, holder())}
                  onContextMenu={(e) => {
                    const worktree = holder()
                    if (!worktree) return
                    e.preventDefault()
                    props.onContextMenu(worktree, e)
                  }}
                >
                  <span class="wt-stack-pr">{member.pr == null ? 'no PR' : `#${member.pr}`}</span>
                  <span class="wt-stack-branch">{member.branch}</span>
                  <Show when={holder()}>{(worktree) => <StateDot state={app.stateOf(worktree().id)} />}</Show>
                </button>
              )
            }}
          </For>
        </div>
        <Show when={canStartSession(props.folded.home)}>
          <button type="button" class="wt-stack-action" title="Start Claude on a task, putting each part on the branch it belongs on" onClick={() => app.setUi('delegateWorktreeId', props.folded.home.id)}>
            <Icon name="agent" size={11} />
            <span class="wt-stack-branch">Delegate…</span>
          </button>
        </Show>
        <button type="button" class="wt-stack-action" title="Run the project’s measure command on each branch, and chart how it changes up the stack" onClick={() => app.setUi('measureWorktreeId', props.folded.home.id)}>
          <Icon name="gauge" size={11} />
          <span class="wt-stack-branch">Measure across the stack…</span>
        </button>
      </Show>
    </div>
  )
}

/** `group` is null for Main, which sits above the groups. */
function WorktreeRow(props: { worktree: Worktree; group: SidebarGroup | ReviewGroup | null; onContextMenu(e: MouseEvent): void }) {
  const app = useApp()
  const state = () => app.stateOf(props.worktree.id)
  const pr = () => app.data.prs[props.worktree.id]
  const selected = () => app.worktree()?.id === props.worktree.id
  const archiving = () => isArchiving(props.worktree.id)
  const unread = () => unreadWorktree(app, props.worktree.id)
  const dim = () => props.group === 'merged' || props.group === 'closed' || archiving()
  const provisioning = () => props.worktree.provisioning
  const busy = () => provisioning()?.status === 'running' || archiving()
  const meta = () => {
    const p = provisioning()
    if (archiving()) return 'archiving…'
    if (p?.status === 'running') return 'creating…'
    if (p?.status === 'failed') return p.error ?? 'creation failed'
    const prText = pr() ? `#${pr()!.number}` : props.worktree.isPrimary ? 'project folder' : 'no PR'
    const author = pr() && !pr()!.mine ? pr()!.author : null
    const lastSession = app.sessionsFor(props.worktree.id).map((s) => s.createdAt).sort().at(-1)
    const activity = pr()?.updatedAt ?? lastSession ?? props.worktree.createdAt
    return [prText, author, relativeTime(activity)].filter(Boolean).join(' · ')
  }

  return (
    <button
      type="button"
      class="wt-row"
      data-selected={selected() ? '' : undefined}
      data-attention={state() === 'needs_input' ? '' : undefined}
      data-unread={unread() ? '' : undefined}
      data-dim={dim() ? '' : undefined}
      onClick={() => {
        app.setUi('worktreeByProject', props.worktree.projectId, props.worktree.id)
        app.setUi('section', null)
      }}
      onContextMenu={(e) => { e.preventDefault(); props.onContextMenu(e) }}
    >
      <span class="wt-bar" data-state={state()} data-group={state() === 'idle' ? props.group ?? undefined : undefined}>
        <Show when={state() === 'running'}><span class="throb" /></Show>
      </span>
      <span class="wt-main">
        <span class="wt-name">{props.worktree.name}</span>
        <span class="wt-meta-line">
          <StateTag state={state()} />
          <Show when={props.worktree.origin?.kind === 'workflow'}>
            <span class="g-tag wt-origin" title="Made by a workflow run">workflow</span>
          </Show>
          <Show when={props.worktree.origin?.kind === 'schedule'}>
            <span class="g-tag wt-origin" title="Made by a workflow’s schedule">scheduled</span>
          </Show>
          <Show when={app.data.git[props.worktree.id]?.operation}>
            {(operation) => <span class="g-tag wt-operation" title={`A ${operation()} is in progress`}>{GIT_OPERATION_LABELS[operation()].tag}</span>}
          </Show>
          <span class="wt-meta" data-error={provisioning()?.status === 'failed' ? '' : undefined}>{meta()}</span>
        </span>
      </span>
      <Show when={app.docker(props.worktree.id)?.running}>
        {(running) => (
          <span class="wt-docker" title={`${running()} running container${running() === 1 ? '' : 's'}`}>
            <Icon name="docker" size={12} />
          </span>
        )}
      </Show>
      <span class="wt-indicator">
        <Show when={!busy()} fallback={<Icon name="loader" size={10} class="g-spinner" />}>
          <Show when={state() === 'idle' && unread()} fallback={<StateDot state={state()} />}>
            <UnreadDot />
          </Show>
        </Show>
      </span>
    </button>
  )
}
