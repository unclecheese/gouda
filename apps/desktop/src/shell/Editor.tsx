import { createMemo, createSignal, Show } from 'solid-js'
import { EditorView } from '@gouda/plugin-editor/client/EditorView.tsx'
import { GoToFile as GoToFileDialog } from '@gouda/plugin-editor/client/GoToFile.tsx'
import { openTab, readTabs, writeTabs } from '@gouda/plugin-editor/client/tabs.ts'
import { useApp } from '../state/app.tsx'

// Bumped to remount the Editor, so that one already on screen picks up tabs opened from outside it.
const [mount, setMount] = createSignal(1)

export function Editor() {
  const app = useApp()
  const shown = createMemo(
    () => {
      const worktreeId = app.worktree()?.id
      return worktreeId ? { worktreeId, mount: mount() } : null
    },
    null,
    { equals: (a, b) => a?.worktreeId === b?.worktreeId && a?.mount === b?.mount },
  )
  return <Show when={shown()} keyed>{({ worktreeId }) => <EditorView api={app.api} worktreeId={worktreeId} />}</Show>
}

/** ⌘P over the selected worktree. A picked file opens as a preview tab in the Editor. */
export function GoToFile() {
  const app = useApp()
  const open = (worktreeId: string, path: string) => {
    writeTabs(worktreeId, openTab(readTabs(worktreeId), path, true))
    setMount((n) => n + 1)
    app.setUi({ tool: 'editor', section: null })
  }
  return (
    <Show when={app.ui.goToFileOpen && app.worktree()?.id} keyed>
      {(worktreeId) => (
        <GoToFileDialog api={app.api} worktreeId={worktreeId} onOpen={(path) => open(worktreeId, path)} onClose={() => app.setUi('goToFileOpen', false)} />
      )}
    </Show>
  )
}
