import { Show } from 'solid-js'
import { Alert, Badge, Button, EmptyState, IconButton, Spinner } from '@gouda/ui/kit.tsx'
import type { SourceItemKey } from '../contract.ts'
import type { SourcesApi } from './api.ts'
import { createSourceDetail, createWorktreeLinks } from './state.ts'
import type { SourceView } from './view.ts'

/**
 * One item read in full: its title, Refresh, Copy link and state, Start a worktree and Link to this worktree,
 * then the provider's own detail. Without `onStart`, as for an item the project doesn't map, it offers neither.
 */
export function ItemDetail(props: {
  api: SourcesApi
  view: SourceView
  itemKey: SourceItemKey
  /** The worktree selected in the project, which the item can be linked to. */
  worktree: { id: string; name: string } | null
  onOpen(url: string): void
  onReconnect(): void
  onOpenItem(identifier: string): void
  onStart?(): void
  onFail(error: unknown): void
}) {
  const source = createSourceDetail({ api: props.api, key: props.itemKey })
  const links = createWorktreeLinks(props.api, () => props.worktree?.id ?? null)
  const reconnect = (code: string) => (code === 'needs_auth' ? <Button variant="quiet" onClick={() => props.onReconnect()}>Reconnect</Button> : undefined)

  return (
    <Show
      when={source.item()}
      fallback={
        <Show when={source.failure()} fallback={<div class="src-loading"><Spinner /></div>}>
          {(failure) => (
            <EmptyState
              icon="alert"
              title="Couldn't load this issue."
              body={failure().text}
              action={failure().code === 'needs_auth'
                ? <Button onClick={() => props.onReconnect()}>Reconnect</Button>
                : <Button icon="refresh" onClick={() => void source.refresh()}>Try again</Button>}
            />
          )}
        </Show>
      }
    >
      {(item) => (
        <article class="src-detail-body" aria-label={`${item().identifier} ${item().title}`}>
          <header class="src-detail-head">
            <div class="src-detail-title">
              <span class="src-detail-id">{item().identifier}</span>
              <h2>{item().title}</h2>
            </div>
            <div class="src-row">
              <props.view.Status item={item()} />
              <span class="src-grow" />
              <IconButton icon="refresh" title="Refresh issue" size={13} disabled={source.refreshing()} onClick={() => void source.refresh()} />
              <IconButton icon="copy" title="Copy link" size={13} onClick={() => void navigator.clipboard?.writeText(item().url)} />
              <IconButton icon="external-link" title={`Open in ${props.view.label}`} size={13} onClick={() => props.onOpen(item().url)} />
            </div>
            <Show when={props.onStart}>
              {(start) => (
                <div class="src-row">
                  <Button icon="folder-plus" onClick={() => start()()}>Start a worktree</Button>
                  <Show when={props.worktree}>
                    {(worktree) => (
                      <Show
                        when={links.linked(props.itemKey)}
                        fallback={<Button variant="quiet" icon="paperclip" onClick={() => void links.link(props.itemKey).catch(props.onFail)}>Link to this worktree</Button>}
                      >
                        <Badge tone="muted" title={`Linked to ${worktree().name}`}>Linked to {worktree().name}</Badge>
                        <IconButton icon="x" title="Unlink from this worktree" size={13} onClick={() => void links.unlink(props.itemKey).catch(props.onFail)} />
                      </Show>
                    )}
                  </Show>
                </div>
              )}
            </Show>
          </header>
          <Show when={source.stale()}>
            {(stale) => (
              <Alert tone="warn" title="Couldn't refresh this issue. Showing the last data we got." actions={reconnect(stale().code)}>
                {stale().text}
              </Alert>
            )}
          </Show>
          <props.view.Detail
            item={item()}
            comment={source.comment}
            posting={source.posting()}
            postFailure={source.postFailure()}
            onOpen={props.onOpen}
            onOpenItem={props.onOpenItem}
            readPart={source.readPart}
          />
        </article>
      )}
    </Show>
  )
}
