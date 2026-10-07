import { createSignal, Show, type JSX } from 'solid-js'
import type { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { ContextMenu, IconButton } from '@gouda/ui/kit.tsx'
import { fileReference } from './reference.ts'

/** The tab strip's actions on the active file: point Claude at it, reveal it in the tree, copy its path. */
export function EditorActions(props: {
  path: string
  document: CodeDocument | undefined
  worktreePath: string
  onReveal(path: string): void
  onAddToMessage(reference: string): void
  onNotify(message: string): void
  children?: JSX.Element
}) {
  const [menu, setMenu] = createSignal<{ x: number; y: number } | null>(null)

  const copy = (text: string) => {
    navigator.clipboard.writeText(text).then(
      () => props.onNotify(`Copied ${text}`),
      () => props.onNotify(`Couldn't copy ${text}`),
    )
  }

  return (
    <div class="editor-tab-actions">
      {props.children}
      <Show when={props.document}>
        {(document) => (
          <IconButton
            icon="send"
            size={13}
            title="Add to your message to Claude"
            onClick={() => props.onAddToMessage(fileReference(props.path, document().state))}
          />
        )}
      </Show>
      <IconButton
        icon="ellipsis"
        size={14}
        title="More actions"
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect()
          setMenu({ x: rect.left, y: rect.bottom + 4 })
        }}
      />
      <Show when={menu()}>
        {(at) => (
          <ContextMenu
            x={at().x}
            y={at().y}
            onClose={() => setMenu(null)}
            items={[
              { label: 'Reveal in file tree', icon: 'folder', onSelect: () => props.onReveal(props.path) },
              'separator',
              { label: 'Copy relative path', icon: 'copy', onSelect: () => copy(props.path) },
              { label: 'Copy absolute path', icon: 'copy', onSelect: () => copy(`${props.worktreePath}/${props.path}`) },
            ]}
          />
        )}
      </Show>
    </div>
  )
}
