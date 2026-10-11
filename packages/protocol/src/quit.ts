/**
 * What quitting Gouda would stop: the titles of sessions Claude is working in or waiting on, the
 * workflow runs still going, and how many schedules are on in projects that aren't paused.
 */
export type QuitConcerns = { sessions: string[]; runs: { id: string; name: string }[]; schedules: number }
