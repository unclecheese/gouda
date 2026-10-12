import { Show } from 'solid-js'
import { Alert, Button, EmptyState, IconButton, Spinner } from '@gouda/ui/kit.tsx'
import type { SourceItemKey } from '../contract.ts'
import type { SourcesApi } from './api.ts'
import { createSourceDetail } from './state.ts'
import type { SourceView } from './view.ts'

/** One item read in full: its title, Refresh, Copy link and state, then the provider's own detail. */
export function ItemDetail(props: {
  api: SourcesApi
  view: SourceView
  itemKey: SourceItemKey
  onOpen(url: string): void
  onReconnect(): void
  onOpenItem(identifier: string): void
}) {
  const source = createSourceDetail({ api: props.api, key: props.itemKey })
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
          />
        </article>
      )}
    </Show>
  )
}
