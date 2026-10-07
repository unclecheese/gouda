// Whether files open in the code editor or in the reader's own `$EDITOR` in a terminal. A device
// preference, so it lives in local storage rather than the service's settings.

export type EditorMode = 'graphical' | 'terminal'

const KEY = 'gouda.editor.mode'

export function readEditorMode(): EditorMode {
  try {
    return localStorage.getItem(KEY) === 'terminal' ? 'terminal' : 'graphical'
  } catch {
    return 'graphical'
  }
}

export function writeEditorMode(mode: EditorMode): void {
  try {
    localStorage.setItem(KEY, mode)
  } catch {
    // Without storage, the mode lasts as long as the app.
  }
}
