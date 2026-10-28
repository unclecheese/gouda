import { Show } from 'solid-js'
import { Icon, IconButton } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'

export function TitleBar(props: { attentionCount: number }) {
  const app = useApp()
  return (
    <div class="titlebar" data-tauri-drag-region>
      <IconButton
        icon="panel-left"
        size={16}
        title={app.ui.railCollapsed ? 'Show projects rail' : 'Hide projects rail'}
        active={app.ui.railCollapsed}
        onClick={() => app.setUi('railCollapsed', (v) => !v)}
      />
      <div class="titlebar-crumbs">
        <span class="gouda-mark">G</span>
        <span class="brand">gouda</span>
        <Show
          when={!app.ui.home}
          fallback={
            <>
              <span class="sep">/</span>
              <span class="strong">home</span>
            </>
          }
        >
          <Show when={app.project()}>
            {(p) => (
              <>
                <span class="sep">/</span>
                <span>{p().slug}</span>
              </>
            )}
          </Show>
          <Show when={app.worktree()}>
            {(w) => (
              <>
                <span class="sep">/</span>
                <span class="strong">{w().name}</span>
              </>
            )}
          </Show>
        </Show>
      </div>
      <div class="titlebar-right">
        <button type="button" class="jump-pill" title="Jump to…" onClick={() => app.setUi('palette', { at: null })}>
          <Icon name="search" size={12} />
          jump to…
          <span class="key">⌘K</span>
        </button>
        <span class="bell">
          <IconButton icon="bell" size={16} title="Notifications (coming soon)" />
          <Show when={props.attentionCount > 0}>
            <span class="bell-badge">{props.attentionCount}</span>
          </Show>
        </span>
      </div>
    </div>
  )
}
