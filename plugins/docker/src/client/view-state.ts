export type DetailTab = 'info' | 'logs' | 'stats' | 'terminal'
export type DetailState = { tab: DetailTab; follow: boolean; query: string }

const details = new Map<string, DetailState>()

/** Remembered for the app session: each container's tab, Follow and find. */
export const detailState = (container: string): DetailState | undefined => details.get(container)
export const rememberDetail = (container: string, state: DetailState): void => void details.set(container, state)
