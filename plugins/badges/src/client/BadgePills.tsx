import { createEffect, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { messageOf } from '@gouda/ui/errors.ts'
import { Badge as Tag, ContextMenu, Pill, PillAction, PillSegment, StatusDot, type ContextMenuItem, type Tone } from '@gouda/ui/kit.tsx'
import { BADGE_CHECK_EVERY_MS, type Badge, type BadgeAction, type BadgeActionResult, type BadgeParamValues, type BadgeState, type BadgeTone, type ProjectBadges, type RunBadgeAction } from '../contract.ts'
import { ActionDialog } from './ActionDialog.tsx'
import type { BadgesApi } from './api.ts'
import './badges.css'

/** After an action, how often a badge checks until it's up, and for how long. */
const HURRY_EVERY_MS = 15_000
const HURRY_FOR_MS = 3 * 60_000

/** A workflow run's status edge, as `workflows:run-changed` says it. */
type RunChanged = { runId: string; rootRunId: string; status: string }

/** How a workflow run that ended ended, and what to say about it, if anything. */
const ENDINGS: Record<string, string | null> = {
  done: null,
  cancelled: null,
  'completed-with-failures': 'finished with failures',
  failed: 'failed',
  'safety-rail': 'stopped at a safety rail',
}

type PillProps = { api: BadgesApi; worktreeId: string; onOpen(url: string): void; onError(error: unknown): void }

/** What a drawn pill says of itself: its status's tone once it has one, and whether an action of its is running. */
type PillReport = { tone: BadgeTone | null; busy: boolean }

/**
 * The project's badges in a worktree's title bar, leaving out those for pull requests while it has none, and those
 * that need a badge whose status isn't one they show by. They're read again whenever the window comes back to the
 * front, as a badge file is edited elsewhere, and a badge that didn't change keeps its pill and its last check. A file
 * Gouda couldn't use all of shows as a warning that opens the Title bar settings.
 */
export function BadgePills(props: PillProps & { projectId: string; hasPullRequest: boolean; onSettings(): void }) {
  const [found, setFound] = createSignal<ProjectBadges | null>(null)
  let seen = ''
  const load = (quiet: boolean) =>
    props.api.get<ProjectBadges>(`/v1/projects/${props.projectId}/badges`).then(
      (next) => {
        const text = JSON.stringify(next)
        if (text === seen) return
        seen = text
        const before = new Map((found()?.badges ?? []).map((badge) => [badge.id, badge]))
        const same = (badge: Badge) => {
          const was = before.get(badge.id)
          return was && JSON.stringify(was) === JSON.stringify(badge) ? was : badge
        }
        setFound({ ...next, badges: next.badges.map(same) })
      },
      (error) => !quiet && props.onError(error),
    )
  void load(false)
  const again = () => void load(true)
  window.addEventListener('focus', again)
  onCleanup(() => window.removeEventListener('focus', again))
  const [reports, setReports] = createSignal<Record<string, PillReport>>({})
  const report = (id: string, next: PillReport | null) =>
    setReports((all) => {
      const { [id]: _, ...rest } = all
      return next ? { ...rest, [id]: next } : rest
    })
  const met = (badge: Badge) => {
    if (!badge.needs || reports()[badge.id]?.busy) return true
    const tone = reports()[badge.needs.badge]?.tone
    return tone != null && badge.needs.tones.includes(tone)
  }
  const shown = () => (found()?.badges ?? []).filter((badge) => (badge.shows === 'all' || props.hasPullRequest) && met(badge))
  const problems = () => found()?.problems ?? []
  return (
    <>
      <Show when={problems().length}>
        <Pill title={problems().map((problem) => problem.message).join('\n')}>
          <PillSegment>
            <button type="button" class="badge-pill" aria-label="Badge file problems" onClick={() => props.onSettings()}>
              <StatusDot tone="warn" />
              <span class="muted">{problems().length === 1 ? '1 badge problem' : `${problems().length} badge problems`}</span>
            </button>
          </PillSegment>
        </Pill>
      </Show>
      <For each={shown()}>{(badge) => <BadgePill {...props} badge={badge} onReport={(next) => report(badge.id, next)} />}</For>
    </>
  )
}

const TONES: Record<BadgeTone, Tone> = { success: 'ok', error: 'danger', warn: 'warn', info: 'neutral' }

/**
 * One badge: its label, opening its link, and its status in its colour, opening a menu of its actions. A badge with no
 * status keeps its actions behind a menu button. An action shows as running until its command exits or its workflow's
 * run ends. It checks when it's drawn, then every few minutes, and every few seconds for a while after an action until
 * its status is green.
 */
function BadgePill(props: PillProps & { badge: Badge; onReport(report: PillReport | null): void }) {
  const base = () => `/v1/worktrees/${props.worktreeId}/badges/${props.badge.id}`
  const [state, setState] = createSignal<BadgeState | null>(null)
  const [running, setRunning] = createSignal<BadgeAction | null>(null)
  const [menu, setMenu] = createSignal<{ x: number; y: number } | null>(null)
  const [asking, setAsking] = createSignal<BadgeAction | null>(null)
  const checks = () => props.badge.check !== 'none'
  let timer: ReturnType<typeof setTimeout> | undefined
  let hurryUntil = 0
  let gone = false
  // A run can end before its start is answered, so endings are kept from before then.
  const ended = new Map<string, string>()
  const waiting = new Map<string, (status: string) => void>()
  onCleanup(props.api.on('workflows:run-changed', (payload: RunChanged) => {
    if (payload.runId !== payload.rootRunId || !(payload.status in ENDINGS)) return
    ended.set(payload.runId, payload.status)
    waiting.get(payload.runId)?.(payload.status)
  }))
  const end = (runId: string) => new Promise<string>((resolve) => {
    const status = ended.get(runId)
    if (status) resolve(status)
    else waiting.set(runId, resolve)
  })

  const check = async () => {
    clearTimeout(timer)
    try {
      setState(await props.api.get<BadgeState>(`${base()}/state`))
    } catch (error) {
      setState({ url: state()?.url ?? null, status: checks() ? { text: 'down', tone: 'error' } : null, detail: messageOf(error) })
    }
    if (gone || (!checks() && props.badge.linkKind !== 'command')) return
    const hurry = Date.now() < hurryUntil && state()?.status?.tone !== 'success'
    timer = setTimeout(() => void check(), hurry ? HURRY_EVERY_MS : BADGE_CHECK_EVERY_MS)
  }
  onMount(() => void check())
  createEffect(() => props.onReport({ tone: state()?.status?.tone ?? null, busy: running() != null }))
  onCleanup(() => {
    gone = true
    clearTimeout(timer)
    props.onReport(null)
  })

  const act = async (action: BadgeAction, params?: BadgeParamValues) => {
    setRunning(action)
    try {
      const result = await props.api.post<BadgeActionResult>(`${base()}/actions/${action.id}`, params ? ({ params } satisfies RunBadgeAction) : undefined)
      if (!result.ok) props.onError(new Error(result.error ?? `${action.label} failed.`))
      else {
        const status = result.runId ? await end(result.runId) : 'done'
        const ending = ENDINGS[status]
        if (ending) props.onError(new Error(`${props.badge.label}: ${action.label} ${ending}. Its run is in Workflows.`))
        hurryUntil = Date.now() + HURRY_FOR_MS
      }
    } catch (error) {
      props.onError(error)
    } finally {
      setRunning(null)
    }
    if (!gone) void check()
  }

  const status = (): { text: string; tone: Tone } | null => {
    const action = running()
    if (action) return { text: `${action.label}…`, tone: 'accent' }
    if (!checks()) return null
    const now = state()?.status
    return now ? { text: now.text, tone: TONES[now.tone] } : { text: 'checking', tone: 'muted' }
  }
  const items = (): ContextMenuItem[] => {
    const actions = props.badge.actions.map((action): ContextMenuItem => ({
      label: action.params.length ? `${action.label}…` : action.label,
      icon: 'play',
      disabled: running() != null,
      onSelect: () => (action.params.length ? setAsking(action) : void act(action)),
    }))
    const again: ContextMenuItem[] = checks() || props.badge.linkKind === 'command' ? [{ label: 'Check now', icon: 'refresh', onSelect: () => void check() }] : []
    return actions.length && again.length ? [...actions, 'separator', ...again] : [...actions, ...again]
  }
  const openMenu = (event: MouseEvent) => {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    setMenu({ x: rect.left, y: rect.bottom + 4 })
  }

  return (
    <>
      <Pill title={[state()?.url, state()?.detail].filter(Boolean).join('\n') || props.badge.label}>
        <PillSegment>
          <button
            type="button"
            class="badge-pill"
            aria-label={props.badge.label}
            onClick={() => {
              const url = state()?.url
              if (url) props.onOpen(url)
              else void check()
            }}
          >
            <span class={status() ? 'muted' : 'strong'}>{props.badge.label}</span>
          </button>
          <Show when={status()}>
            {(now) => (
              <button type="button" class="badge-status" aria-label={`${props.badge.label}: ${now().text}`} aria-haspopup="menu" onClick={openMenu}>
                <Tag tone={now().tone}>{now().text}</Tag>
              </button>
            )}
          </Show>
        </PillSegment>
        <Show when={!status() && items().length}>
          <PillAction icon="ellipsis" title={`${props.badge.label} actions`} onClick={openMenu} />
        </Show>
      </Pill>
      <Show when={menu()}>{(at) => <ContextMenu x={at().x} y={at().y} items={items()} onClose={() => setMenu(null)} />}</Show>
      <Show when={asking()}>
        {(action) => (
          <ActionDialog
            badge={props.badge.label}
            action={action()}
            onClose={() => setAsking(null)}
            onRun={(values) => {
              const chosen = action()
              setAsking(null)
              void act(chosen, values)
            }}
          />
        )}
      </Show>
    </>
  )
}
