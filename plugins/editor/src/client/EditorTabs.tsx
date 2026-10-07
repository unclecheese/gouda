import { For, Show, type JSX } from 'solid-js'
import type { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { Icon } from '@gouda/ui/kit.tsx'
import type { OpenTabs } from './tabs.ts'

const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** The open files as tabs: a click shows one, a double click pins a preview, a middle click closes. `children` are the actions at the end. */
export function EditorTabs(props: {
  tabs: OpenTabs
  documents: Record<string, CodeDocument>
  onShow(path: string): void
  onPin(path: string): void
  onClose(path: string): void
  children?: JSX.Element
}) {
  return (
    <div class="tabstrip editor-tabs" role="tablist" aria-label="Open files">
      <For each={props.tabs.files}>
        {(tab) => (
          <div
            class="tab"
            role="tab"
            aria-label={basename(tab.path)}
            aria-selected={props.tabs.active === tab.path}
            data-active={props.tabs.active === tab.path ? '' : undefined}
            data-preview={tab.ephemeral ? '' : undefined}
            title={tab.path}
            onClick={() => props.onShow(tab.path)}
            onDblClick={() => props.onPin(tab.path)}
            onAuxClick={(e) => e.button === 1 && props.onClose(tab.path)}
          >
            <span class="tab-name">{basename(tab.path)}</span>
            <Show when={props.documents[tab.path]?.dirty()}>
              <span class="tab-dot" data-state="dirty" role="img" aria-label="Unsaved changes" />
            </Show>
            <button
              type="button"
              class="tab-close"
              aria-label={`Close ${basename(tab.path)}`}
              title="Close (⌘W)"
              onClick={(e) => { e.stopPropagation(); props.onClose(tab.path) }}
            >
              <Icon name="x" size={10} stroke={2.4} />
            </button>
          </div>
        )}
      </For>
      {props.children}
    </div>
  )
}
