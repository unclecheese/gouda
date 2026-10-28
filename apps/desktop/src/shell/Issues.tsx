import { createMemo, createResource, createSignal, For, onCleanup, Show } from 'solid-js'
import { messageOf } from '@gouda/ui/errors.ts'
import { Alert, Chip, EmptyState, IconButton } from '@gouda/ui/kit.tsx'
import { sameItem, type ProjectSource, type SourceConnection, type SourceItem, type SourceItemKey, type SourceItemList, type SourceLink } from '@gouda/plugin-sources/contract.ts'
import { ItemDetail } from '@gouda/plugin-sources/client/ItemDetail.tsx'
import { IssuesSection } from '@gouda/plugin-sources/client/IssuesSection.tsx'
import { LinkedIssues } from '@gouda/plugin-sources/client/LinkedIssues.tsx'
import { linearView } from '@gouda/plugin-linear/client/view.tsx'
import { rollbarView } from '@gouda/plugin-rollbar/client/view.tsx'
import { useApp, type App } from '../state/app.tsx'
import { openExternal } from '../state/dialogs.ts'
import { startWhenReady } from '../state/sessions.ts'
import { openNewWorktree } from '../state/worktrees.ts'
import { SearchPicker } from '../views/SearchPicker.tsx'
import { createWorkflowMenu } from './WorkflowMenu.tsx'
import { openWorktree } from './Workflows.tsx'

const VIEWS = [linearView, rollbarView]

/** Where the issue views send the user to replace a source's key, or to map the project's sources. */
const settingsLinks = (app: App, projectId: string) => ({
  onReconnect: () => app.setUi('settingsOpen', true),
  onMapSources: () => app.setUi('projectSettingsId', projectId),
})

/** Opens a URL in the user's browser. */
const opener = (app: App) => (url: string) => void openExternal(url).catch(app.fail)

/** The Issues section, on the selected project. */
export function Issues() {
  const app = useApp()
  const workflows = createWorkflowMenu(app)
  return (
    <Show when={app.project()} keyed fallback={<EmptyState icon="circle-dot" title="No project selected" body="Pick a project to see its issues." />}>
      {(project) => (
        <>
          <IssuesSection
            api={app.api}
            projectId={project.id}
            views={VIEWS}
            selected={app.ui.issueByProject[project.id] ?? null}
            onSelect={(item) => app.setUi('issueByProject', project.id, item)}
            {...settingsLinks(app, project.id)}
            onOpen={opener(app)}
            worktree={linkable(app)}
            onStarted={(worktree, prompt) => {
              openNewWorktree(app, worktree)
              if (prompt) startWhenReady(app, worktree.id, prompt)
            }}
            onGoToWorktree={(id) => openWorktree(app, id)}
            onFail={app.fail}
            onItemContextMenu={(item, event) => void workflows.open({ for: 'issue', projectId: project.id, item }, event)}
          />
          {workflows.view()}
        </>
      )}
    </Show>
  )
}

/** The worktree on screen, which an issue can be linked to unless it's archived. */
function linkable(app: App): { id: string; name: string } | null {
  const worktree = app.worktree()
  return worktree && worktree.archivedAt == null ? { id: worktree.id, name: worktree.name } : null
}

/** Selects `item` in the Issues section and opens it there. */
function openIssue(app: App, projectId: string, item: SourceItemKey): void {
  app.setUi('issueByProject', projectId, item)
  app.setUi('section', 'issues')
}

/**
 * A pull request's Linked issues: those its worktree links, when it has one, and those its description links to.
 * Picking one opens it in the Issues section.
 */
export function PullLinkedIssues(props: { projectId: string; worktreeId: string | null; body: string | null }) {
  const app = useApp()
  return (
    <LinkedIssues
      api={app.api}
      views={VIEWS}
      worktreeId={props.worktreeId}
      text={props.body}
      onSelect={(item) => openIssue(app, props.projectId, item)}
      onOpen={opener(app)}
      onConnect={settingsLinks(app, props.projectId).onReconnect}
    />
  )
}

/**
 * The Issue tool: the issue the worktree on screen is linked to, read in full, with a chip for each when it's linked to
 * several. Linked to none, it offers a search of the project's issues to link one.
 */
export function WorktreeIssue() {
  const app = useApp()
  return (
    <Show when={app.worktree()} keyed>
      {(worktree) => (
        <Show when={app.issueLinks(worktree.id).length} fallback={<LinkIssue projectId={worktree.projectId} worktreeId={worktree.id} />}>
          <LinkedItem projectId={worktree.projectId} worktreeId={worktree.id} />
        </Show>
      )}
    </Show>
  )
}

const SEARCH_DELAY_MS = 250

/** A search of the project's issues, in each source it maps, whose pick is linked to the worktree. */
function LinkIssue(props: { projectId: string; worktreeId: string }) {
  const app = useApp()
  const project = encodeURIComponent(props.projectId)
  const [views] = createResource(async () => {
    const [sources, connections] = await Promise.all([
      app.api.get<ProjectSource[]>(`/v1/projects/${project}/sources`),
      app.api.get<SourceConnection[]>('/v1/sources/connections'),
    ])
    const providers = new Set(sources.flatMap((source) => connections.find((conn) => conn.id === source.connectionId)?.provider ?? []))
    return VIEWS.filter((view) => providers.has(view.provider))
  })
  const [query, setQuery] = createSignal('')
  let timer: ReturnType<typeof setTimeout> | undefined
  const search = (typed: string) => {
    clearTimeout(timer)
    timer = setTimeout(() => setQuery(typed.trim()), SEARCH_DELAY_MS)
  }
  onCleanup(() => clearTimeout(timer))
  const [found] = createResource(() => !views.error && views() && { shown: views()!, q: query() }, async ({ shown, q }) => {
    const lists = await Promise.all(shown.map((view) =>
      app.api.get<SourceItemList>(`/v1/projects/${project}/sources/${encodeURIComponent(view.provider)}/items${q ? `?q=${encodeURIComponent(q)}` : ''}`)))
    return lists.flatMap((list) => list.items)
  })
  const [picked, setPicked] = createSignal<SourceItem | null>(null)
  const link = async (item: SourceItem | null) => {
    setPicked(item)
    if (!item) return
    try {
      await app.api.post<SourceLink[]>(`/v1/worktrees/${encodeURIComponent(props.worktreeId)}/links`, { provider: item.provider, connectionId: item.connectionId, identifier: item.identifier })
    } catch (error) {
      setPicked(null)
      app.fail(error)
    }
  }
  const viewOf = (item: SourceItem) => VIEWS.find((view) => view.provider === item.provider)
  return (
    <div class="issue-link">
      <EmptyState icon="circle-dot" title="No issue linked" body="Link this worktree to the issue it's for. Claude is told about it in every session here." />
      <Show when={views.error ?? found.error}>{(error) => <Alert tone="warn" title="Couldn't search the issues.">{messageOf(error())}</Alert>}</Show>
      <SearchPicker
        items={found.error ? [] : (found.latest ?? [])}
        fields={(item) => [item.identifier, item.title]}
        row={(item) => {
          const view = viewOf(item)
          return view ? <view.Row item={item} workspace={null} /> : <span>{item.identifier} {item.title}</span>
        }}
        picked={picked()}
        onPick={(item) => void link(item)}
        onQuery={search}
        placeholder="Search by title or identifier"
        none="This project shows no issues."
        noMatch={(typed) => (found.loading ? 'Searching…' : typed.trim() ? `No issues match “${typed.trim()}”.` : 'No open issues.')}
      />
    </div>
  )
}

function LinkedItem(props: { projectId: string; worktreeId: string }) {
  const app = useApp()
  const links = createMemo(() => app.issueLinks(props.worktreeId))
  const [picked, setPicked] = createSignal<SourceItemKey | null>(null)
  const shown = () => links().find((link) => picked() && sameItem(link, picked()!)) ?? links()[0]
  const viewOf = (provider: string) => VIEWS.find((view) => view.provider === provider)
  const unlink = (link: SourceLink) => {
    const query = new URLSearchParams({ provider: link.provider, connection: link.connectionId, identifier: link.identifier })
    void app.api.del(`/v1/worktrees/${encodeURIComponent(props.worktreeId)}/links?${query}`).catch(app.fail)
  }
  return (
    <div class="src-detail">
      <div class="src-linked-chips" role="toolbar" aria-label="Linked issues">
        <Show when={links().length > 1}>
          <For each={links()}>
            {(link) => (
              <Chip title={link.title} selected={shown() === link} onClick={() => setPicked(link)}>
                {link.identifier}
              </Chip>
            )}
          </For>
        </Show>
        <span class="src-grow" />
        <Show when={shown()}>
          {(link) => <IconButton icon="x" size={13} title={`Unlink ${link().identifier} from this worktree`} onClick={() => unlink(link())} />}
        </Show>
      </div>
      <Show when={shown()} keyed>
        {(link) => (
          <Show when={viewOf(link.provider)} fallback={<EmptyState icon="circle-dot" title={link.identifier} body={`Gouda can't show ${link.provider} items here.`} />}>
            {(view) => (
              <ItemDetail
                api={app.api}
                view={view()}
                itemKey={{ provider: link.provider, connectionId: link.connectionId, identifier: link.identifier }}
                worktree={null}
                onOpen={opener(app)}
                onReconnect={settingsLinks(app, props.projectId).onReconnect}
                onOpenItem={(identifier) => openIssue(app, props.projectId, { provider: link.provider, connectionId: link.connectionId, identifier })}
                onFail={app.fail}
              />
            )}
          </Show>
        )}
      </Show>
    </div>
  )
}
