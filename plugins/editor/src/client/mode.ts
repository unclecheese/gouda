// Whether files open in the code editor or in the reader's own `$EDITOR` in a terminal. A device
// preference, so it lives in local storage rather than the service's settings.
import { readStored, writeStored } from './storage.ts'

export type EditorMode = 'graphical' | 'terminal'

const KEY = 'gouda.editor.mode'

export function readEditorMode(): EditorMode {
  return readStored(KEY) === 'terminal' ? 'terminal' : 'graphical'
}

export function writeEditorMode(mode: EditorMode): void {
  writeStored(KEY, mode)
}
