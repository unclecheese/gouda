import { createSignal, Show, type JSX } from 'solid-js'
import { Button, EmptyState, IconButton, PanelResize, Spinner } from '@gouda/ui/kit.tsx'
import type { TestFilter } from '@gouda/core/test-files.ts'
import type { OpenInEditor } from '@gouda/plugin-changes/client/OpenInEditor.tsx'
import type { GitHubApi } from '../api.ts'
import { Overview } from './Overview.tsx'
import { PrDiff } from './PrDiff.tsx'
import type { ResolveInWorktreeHandler } from './ResolveInWorktree.tsx'
import { Sections } from './Sections.tsx'
import { createPull } from './state.ts'
import { createThreadExtras } from './Threads.tsx'
import './pr.css'

const COLLAPSED_KEY = 'gouda.pr.sectionsCollapsed'

/** Where each pull's sections column was scrolled to, for as long as the app is open. */
const scrollMemory = new Map<string, number>()

const readCollapsed = () => {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

export type PullRequestViewProps = {
  api: GitHubApi
  /** `owner/name`. */
  repo: string
  number: number
  onOpen(url: string): void
  onReconnect(): void
  onOpenInEditor?: OpenInEditor
  /** Archives the pull request's worktree, offered once it has merged. */
  onArchive?(): void
  /** Rebases its worktree on the base or merges the base in, offered while it has conflicts. */
  onResolve?: ResolveInWorktreeHandler
  /** The issues the pull request points at, under its description. `body` is the description in Markdown. */
  linkedIssues?(body: () => string | null): JSX.Element
  /** Which files are tests, which the diff and the Files list leave out while tests are hidden. */
  tests?: TestFilter
}

/** The Pull request tool: the overview and sections in a column beside the diff. */
export function PullRequestView(props: PullRequestViewProps) {
  const pull = createPull({ api: props.api, repo: props.repo, number: props.number })
  const extras = createThreadExtras(pull, props.onOpen)
  const memory = `${props.repo.toLowerCase()}#${props.number}`
  const [collapsed, setCollapsed] = createSignal(readCollapsed())
  const toggle = () => {
    setCollapsed(!collapsed())
    try {
      localStorage.setItem(COLLAPSED_KEY, collapsed() ? '1' : '0')
    } catch {
      // Without storage the choice lasts until the app closes.
    }
  }

  return (
    <Show
      when={pull.detail()}
      fallback={
        <Show when={pull.loadFailure()} fallback={<div class="pr-loading"><Spinner /></div>}>
          {(failure) => (
            <EmptyState
              icon="alert"
              title="Couldn't load this pull request."
              body={failure().text}
              action={failure().code === 'reauth'
                ? <Button onClick={() => props.onReconnect()}>Reconnect GitHub</Button>
                : <Button icon="refresh" onClick={() => void pull.load(true)}>Try again</Button>}
            />
          )}
        </Show>
      }
    >
      <div class="pr" data-collapsed={collapsed() ? '' : undefined}>
        <aside class="pr-nav" aria-label="Pull request details">
          <div class="pr-nav-bar">
            <IconButton icon="panel-left" title={collapsed() ? 'Show details' : 'Hide details'} size={13} onClick={toggle} />
          </div>
          <Show when={!collapsed()}>
            <div
              class="pr-nav-scroll"
              ref={(el) => requestAnimationFrame(() => (el.scrollTop = scrollMemory.get(memory) ?? 0))}
              onScroll={(e) => scrollMemory.set(memory, e.currentTarget.scrollTop)}
            >
              <Overview pull={pull} onReconnect={props.onReconnect} onArchive={props.onArchive} onResolve={props.onResolve} />
              <Sections pull={pull} onOpen={props.onOpen} linkedIssues={props.linkedIssues} tests={props.tests} />
            </div>
          </Show>
        </aside>
        <Show when={!collapsed()}>
          <PanelResize id="pr-nav" label="Resize the pull request details" min={280} />
        </Show>
        <div class="pr-main">
          <PrDiff pull={pull} extras={extras} onOpenInEditor={props.onOpenInEditor} tests={props.tests} />
        </div>
      </div>
    </Show>
  )
}
