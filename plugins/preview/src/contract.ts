/** A preview's address, whether it's loading, and which ways its history goes, as the host last said. */
export type PreviewState = { key: string; url: string; loading: boolean; canGoBack: boolean; canGoForward: boolean }

export type PreviewRect = { x: number; y: number; width: number; height: number }

export type PreviewAction = 'back' | 'forward' | 'reload' | 'stop' | 'devtools'

/**
 * What draws previews: one native webview per key, a worktree id, placed over the pane's rectangle. The desktop shell's
 * is Tauri's. Opening and loading refuse an address the host won't preview by resolving false.
 */
export type PreviewHost = {
  open(key: string, url: string): Promise<boolean>
  load(key: string, url: string): Promise<boolean>
  bounds(key: string, rect: PreviewRect, viewport: { width: number; height: number }): Promise<void>
  show(key: string): Promise<void>
  hide(key: string): Promise<void>
  command(key: string, action: PreviewAction): Promise<boolean>
  close(key: string): Promise<void>
  /** The preview's state as last heard, undefined while it isn't open. */
  state(key: string): PreviewState | undefined
  onState(handler: (state: PreviewState) => void): () => void
}
