import { createSignal, untrack } from 'solid-js'
import type { Project, Session, Worktree } from '@gouda/protocol/domain.ts'
import { fuzzyScore } from '../fuzzy.ts'

/** What was selected when the palette opened. It's captured once, so a command acts on what was picked from. */
export type CommandContext = {
  project: Project | null
  worktree: Worktree | null
  session: Session | null
  tool: string
}

type CommandCommon<C> = {
  id: string
  title: string
  /** More words to match on, for a command whose title isn't what anyone types. */
  keywords?: readonly string[]
  hint?: string
  /** The keys that run the same action outside the palette, e.g. `⌘⇧D`. */
  shortcut?: string
  /** The group whose frame lists this command. It sits at the root without one. */
  parentId?: string
  /** False hides the command, and everything inside it, from the palette. */
  when?(ctx: C): boolean
}

/** Running it closes the palette once it returns or resolves. A throw keeps the palette open with the message. */
export type ActionCommand<C> = CommandCommon<C> & { kind: 'action'; run(ctx: C): void | Promise<void> }

/** Opens a frame listing the commands that name it as their `parentId`. */
export type GroupCommand<C> = CommandCommon<C> & { kind: 'group' }

/** A search frame's row. A `disabled` one shows, its badge saying why, but can't be picked. */
export type SearchItem = { id: string; title: string; subtitle?: string; badge?: string; disabled?: boolean }

/**
 * Opens a frame whose rows come from `query`. The frame ranks nothing itself; `query` answers in order.
 * Picking a row runs `select`, which closes the palette like an action's `run`.
 */
export type SearchCommand<C> = CommandCommon<C> & {
  kind: 'search'
  placeholder: string
  query(text: string, ctx: C, signal: AbortSignal): Promise<readonly SearchItem[]>
  select(item: SearchItem, ctx: C): void | Promise<void>
}

export type Command<C extends CommandContext = CommandContext> = ActionCommand<C> | GroupCommand<C> | SearchCommand<C>

/**
 * The palette's commands, from the shell and from plugins. Commands list in the order they're
 * registered, which is also how ties in ranking break.
 */
export function createCommandRegistry<C extends CommandContext>() {
  const [commands, setCommands] = createSignal<readonly Command<C>[]>([])
  return {
    commands,
    /**
     * Adds the commands, refusing an id that's taken. The returned function takes them out again, so an
     * effect can re-register commands built from data as it changes.
     */
    register(...added: Command<C>[]): () => void {
      const ids = new Set(untrack(commands).map((c) => c.id))
      for (const command of added) {
        if (ids.has(command.id)) throw new Error(`A palette command with id "${command.id}" is already registered.`)
        ids.add(command.id)
      }
      setCommands((list) => [...list, ...added])
      return () => setCommands((list) => list.filter((c) => !added.includes(c)))
    },
  }
}

export type CommandRegistry<C extends CommandContext> = ReturnType<typeof createCommandRegistry<C>>

/** A palette row: the command, and the titles of the groups between the frame and it. */
export type CommandRow<C extends CommandContext> = { command: Command<C>; trail: string[] }

/**
 * The rows of the frame opened by `frameId`, or of the root when it's null. With no query, the frame's
 * own commands in order. With one, matching commands at any depth below the frame, best first by
 * title or keyword. A command shows only when it and every group above it pass `when`.
 */
export function commandRows<C extends CommandContext>(commands: readonly Command<C>[], ctx: C, frameId: string | null, query: string): CommandRow<C>[] {
  const byId = new Map(commands.map((c) => [c.id, c]))
  const trailOf = (command: Command<C>): string[] | null => {
    const trail: string[] = []
    let parentId = command.parentId ?? null
    while (parentId !== frameId) {
      const parent = parentId === null ? undefined : byId.get(parentId)
      if (!parent || parent.kind !== 'group' || parent.when?.(ctx) === false || trail.length > commands.length) return null
      trail.unshift(parent.title)
      parentId = parent.parentId ?? null
    }
    return trail
  }
  const q = query.trim()
  return commands
    .flatMap((command, at) => {
      if (command.when?.(ctx) === false) return []
      const trail = trailOf(command)
      if (!trail || (!q && trail.length)) return []
      if (!q) return [{ command, trail, at, score: 0 }]
      const scores = [command.title, ...(command.keywords ?? [])].map((text) => fuzzyScore(q, text)).filter((s) => s !== null)
      return scores.length ? [{ command, trail, at, score: Math.max(...scores) }] : []
    })
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .map(({ command, trail }) => ({ command, trail }))
}

/**
 * A search `query` over a list loaded once per palette opening and ranked on every query. A failed
 * load fails each query, and the next opening loads afresh.
 */
export function localSearch<C extends CommandContext, T>(
  load: (ctx: C) => Promise<readonly T[]>,
  rank: (list: readonly T[], text: string) => readonly SearchItem[],
): SearchCommand<C>['query'] {
  const loaded = new WeakMap<C, Promise<readonly T[]>>()
  return async (text, ctx) => {
    let list = loaded.get(ctx)
    if (!list) loaded.set(ctx, (list = load(ctx)))
    return rank(await list, text)
  }
}
