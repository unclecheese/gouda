import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, splitProps, type JSX } from 'solid-js'
import type { Mentionable, PullDetail } from '../../contract.ts'
import { avatarUrl } from './model.ts'
import type { Pull } from './state.ts'

/** How long typing pauses before GitHub is asked who matches. */
const SEARCH_DELAY_MS = 150
const ROWS_SHOWN = 8

/** The `@` being typed before `caret`: where it starts and the login typed after it so far, or null when there isn't one. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const match = /(?:^|[^\w`@/])@([A-Za-z0-9-]{0,39})$/.exec(text.slice(0, caret))
  return match ? { start: caret - match[1]!.length - 1, query: match[1]! } : null
}

/** The people already in the pull request, by login: its author, its reviewers asked and given, and whoever commented or wrote a commit. Bots are left out. */
export function participants(detail: PullDetail | null): string[] {
  if (!detail) return []
  const logins = [
    detail.pull?.author,
    ...detail.requestedReviewers,
    ...detail.reviews.map((review) => review.author),
    ...detail.comments.map((comment) => comment.author),
    ...detail.threads.flatMap((thread) => thread.comments.map((comment) => comment.author)),
    ...detail.commits.map((commit) => commit.authorLogin),
  ]
  const seen = new Set<string>()
  return logins.filter((login): login is string => {
    if (!login || login.endsWith('[bot]') || seen.has(login.toLowerCase())) return false
    seen.add(login.toLowerCase())
    return true
  })
}

/** Who to offer for `query`: the pull request's people whose login has it, those starting with it first, then the rest GitHub found. */
export function mentionRows(query: string, own: string[], found: Mentionable[]): Mentionable[] {
  const wanted = query.toLowerCase()
  const names = new Map(found.map((person) => [person.login.toLowerCase(), person.name]))
  const starts = (login: string) => login.toLowerCase().startsWith(wanted)
  const ours = own
    .filter((login) => login.toLowerCase().includes(wanted))
    .sort((a, b) => Number(!starts(a)) - Number(!starts(b)))
    .map((login) => ({ login, name: names.get(login.toLowerCase()) ?? null }))
  const listed = new Set(ours.map((person) => person.login.toLowerCase()))
  const theirs = found.filter((person) => !listed.has(person.login.toLowerCase()) && `${person.login} ${person.name ?? ''}`.toLowerCase().includes(wanted))
  return [...ours, ...theirs].slice(0, ROWS_SHOWN)
}

const searches = new Map<string, Promise<Mentionable[]>>()

/** Who GitHub says the repo can mention for `query`, asked once a session; a failed search answers no one and is asked again next time. */
function search(pull: Pull, query: string): Promise<Mentionable[]> {
  const key = `${pull.repo.toLowerCase()}\n${query.toLowerCase()}`
  let found = searches.get(key)
  if (!found) {
    found = pull.api.get<Mentionable[]>(`/v1/github/repos/${pull.repo}/mentions?q=${encodeURIComponent(query)}`).catch(() => {
      searches.delete(key)
      return []
    })
    searches.set(key, found)
  }
  return found
}

type Props = Omit<JSX.TextareaHTMLAttributes<HTMLTextAreaElement>, 'onInput' | 'onKeyDown' | 'ref'> & {
  pull: Pull
  ref?: (el: HTMLTextAreaElement) => void
  onInput: JSX.EventHandler<HTMLTextAreaElement, InputEvent>
  onKeyDown?: JSX.EventHandler<HTMLTextAreaElement, KeyboardEvent>
}

/**
 * A text box for the pull request that offers people to mention once an `@` is typed: the pull request's own first,
 * then whoever else GitHub says the repo can mention, found by login or name. The arrows move through them, Enter or
 * Tab picks one, and Escape puts them away until the next `@`. Every other key, ⌘⏎ included, is the box's own.
 */
export function MentionTextarea(props: Props) {
  const [local, rest] = splitProps(props, ['pull', 'ref', 'onInput', 'onKeyDown'])
  let box: HTMLTextAreaElement | undefined
  const [typing, setTyping] = createSignal<{ start: number; query: string } | null>(null)
  const [found, setFound] = createSignal<Mentionable[]>([])
  const [active, setActive] = createSignal(0)
  let dismissed: number | null = null
  const own = createMemo(() => participants(local.pull.detail()))
  const rows = createMemo(() => {
    const at = typing()
    return at ? mentionRows(at.query, own(), found()) : []
  })

  const look = () => {
    const at = box && box.selectionStart === box.selectionEnd ? mentionAt(box.value, box.selectionStart) : null
    if (!at) dismissed = null
    const next = at && at.start !== dismissed ? at : null
    const was = typing()
    if (next?.start !== was?.start || next?.query !== was?.query) {
      setActive(0)
      setTyping(next)
    }
  }
  createEffect(on(() => typing()?.query, (query) => {
    if (query == null) return
    let live = true
    const timer = setTimeout(() => void search(local.pull, query).then((people) => live && setFound(people)), SEARCH_DELAY_MS)
    onCleanup(() => {
      live = false
      clearTimeout(timer)
    })
  }))

  const pick = (person: Mentionable | undefined) => {
    const at = typing()
    if (!person || !at || !box) return
    const spaced = /\s/.test(box.value[box.selectionStart] ?? '')
    const text = spaced ? `@${person.login}` : `@${person.login} `
    box.setRangeText(text, at.start, box.selectionStart, 'end')
    box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
    box.focus()
  }

  const onKeyDown: JSX.EventHandler<HTMLTextAreaElement, KeyboardEvent> = (event) => {
    const list = rows()
    if (list.length && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const step = event.key === 'ArrowDown' ? 1 : -1
        setActive((i) => (i + step + list.length) % list.length)
        return
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && !event.isComposing)) {
        event.preventDefault()
        pick(list[active()])
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        dismissed = typing()?.start ?? null
        setTyping(null)
        return
      }
    }
    local.onKeyDown?.(event)
  }

  return (
    <div class="pr-mention">
      <textarea
        {...rest}
        ref={(el) => {
          box = el
          local.ref?.(el)
        }}
        aria-autocomplete="list"
        aria-expanded={rows().length > 0}
        onInput={(event) => {
          local.onInput(event)
          look()
        }}
        onKeyDown={onKeyDown}
        onKeyUp={look}
        onClick={look}
        onBlur={() => setTyping(null)}
      />
      <Show when={rows().length}>
        <div class="pr-mention-list" role="listbox" aria-label="People to mention">
          <For each={rows()}>
            {(person, i) => (
              <div
                role="option"
                class="pr-mention-row"
                aria-selected={i() === active()}
                onMouseEnter={() => setActive(i())}
                onMouseDown={(event) => {
                  event.preventDefault()
                  pick(person)
                }}
              >
                <img class="g-avatar" src={avatarUrl(person.login)} alt="" width={16} height={16} />
                <span class="pr-mention-login">{person.login}</span>
                <Show when={person.name}>{(name) => <span class="pr-mention-name">{name()}</span>}</Show>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}
