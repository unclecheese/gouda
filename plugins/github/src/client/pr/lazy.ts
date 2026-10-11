import { createSignal, onCleanup, onMount, type Accessor } from 'solid-js'

/**
 * Whether an element has come within a screen of view, once and for good. Without an
 * IntersectionObserver everything counts as near.
 */
export function createNear(element: () => HTMLElement | undefined, root?: () => HTMLElement | undefined): Accessor<boolean> {
  const [near, setNear] = createSignal(typeof IntersectionObserver === 'undefined')
  onMount(() => {
    const el = element()
    if (near() || !el) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setNear(true)
        observer.disconnect()
      }
    }, { root: root?.() ?? null, rootMargin: '100% 0px' })
    observer.observe(el)
    onCleanup(() => observer.disconnect())
  })
  return near
}

/** Text kept in local storage under `key` as it's typed, so it outlives a remount. */
export function createDraft(key: string): [Accessor<string>, (value: string) => void] {
  const read = () => {
    try {
      return localStorage.getItem(key) ?? ''
    } catch {
      return ''
    }
  }
  const [value, setValue] = createSignal(read())
  const set = (next: string) => {
    setValue(next)
    try {
      if (next) localStorage.setItem(key, next)
      else localStorage.removeItem(key)
    } catch {
      // Without storage the draft lasts until the tool closes.
    }
  }
  return [value, set]
}

/** A value kept in local storage under `key` as JSON, so it outlives a remount. Undefined clears it. */
export function createKept<T>(key: string): [Accessor<T | undefined>, (value: T | undefined) => void] {
  const read = (): T | undefined => {
    try {
      const text = localStorage.getItem(key)
      return text == null ? undefined : (JSON.parse(text) as T)
    } catch {
      return undefined
    }
  }
  const [value, setValue] = createSignal<T | undefined>(read())
  const set = (next: T | undefined) => {
    setValue(() => next)
    try {
      if (next === undefined) localStorage.removeItem(key)
      else localStorage.setItem(key, JSON.stringify(next))
    } catch {
      // Without storage the value lasts until the tool closes.
    }
  }
  return [value, set]
}
