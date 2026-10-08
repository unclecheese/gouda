import { createEffect, createSignal, on, onCleanup, type Accessor } from 'solid-js'
import { messageOf } from '../errors.ts'
import type { CommandContext, SearchCommand, SearchItem } from './commands.ts'

export const SEARCH_DEBOUNCE_MS = 150

/** A search frame's latest answer: its rows, or why the query failed. `null` until the first answer. */
export type SearchAnswer = { items: readonly SearchItem[]; error: string | null }

/**
 * Runs `command`'s query for the typed text: at once when the frame opens, and once typing pauses
 * after that. A newer query aborts the one before it, and an answer to an older query is dropped.
 */
export function createSearch<C extends CommandContext>(command: Accessor<SearchCommand<C> | null>, text: Accessor<string>, context: C) {
  const [answer, setAnswer] = createSignal<SearchAnswer | null>(null)
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let controller: AbortController | undefined

  const stop = () => {
    generation++
    clearTimeout(timer)
    controller?.abort()
  }
  const ask = (search: SearchCommand<C>, query: string) => {
    const asked = generation
    const own = (controller = new AbortController())
    search.query(query, context, own.signal).then(
      (items) => asked === generation && setAnswer({ items, error: null }),
      (failure: unknown) => asked === generation && setAnswer({ items: [], error: messageOf(failure) }),
    )
  }

  createEffect(on([command, text], ([search, query], previous) => {
    stop()
    if (search !== previous?.[0]) setAnswer(null)
    if (!search) return
    if (search !== previous?.[0]) return ask(search, query)
    timer = setTimeout(() => ask(search, query), SEARCH_DEBOUNCE_MS)
  }))
  onCleanup(stop)
  return answer
}
