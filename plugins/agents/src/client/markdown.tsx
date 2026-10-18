import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { createMemo, onCleanup } from 'solid-js'
import { findFileRefs, isAbsolute, type FileRef } from './paths.ts'

marked.setOptions({ gfm: true, breaks: false })

/** Attributes that load a URL by themselves, which DOMPurify would otherwise keep. */
const LOADING_ATTRS = ['background', 'poster', 'srcset', 'lowsrc', 'dynsrc']

/** What only Markdown someone else wrote leaves out: anything that styles the page, takes input or plays. */
const FOREIGN_TAGS = ['style', 'form', 'input', 'button', 'video', 'audio', 'source', 'picture', 'svg', 'math']

/**
 * Markdown as safe HTML, never loading anything by an attribute. `foreign` Markdown, someone else's, keeps its line
 * breaks, can't style the page, and has its images made links to them, so nothing loads from it at all.
 */
export function safeMarkdown(text: string, options: { foreign?: boolean } = {}): string {
  const html = marked.parse(text, { async: false, ...(options.foreign ? { breaks: true } : {}) }) as string
  const safe = DOMPurify.sanitize(html, {
    ALLOW_DATA_ATTR: false,
    FORBID_ATTR: options.foreign ? ['style', ...LOADING_ATTRS] : LOADING_ATTRS,
    ...(options.foreign ? { FORBID_TAGS: FOREIGN_TAGS } : {}),
  })
  if (!options.foreign) return safe
  // A template's content is inert, so its images aren't fetched while they're swapped out.
  const template = document.createElement('template')
  template.innerHTML = safe
  for (const image of template.content.querySelectorAll('img')) {
    const src = image.getAttribute('src') ?? ''
    const link = document.createElement('a')
    link.textContent = image.getAttribute('alt')?.trim() || src
    if (/^https?:/i.test(src)) link.setAttribute('href', src)
    image.replaceWith(link)
  }
  return template.innerHTML
}

const mark = (link: HTMLAnchorElement, ref: Omit<FileRef, 'start' | 'end'>) => {
  link.className = 'file-link'
  link.setAttribute('href', '#')
  link.dataset.path = ref.path
  if (ref.line) link.dataset.line = String(ref.line)
  if (ref.endLine) link.dataset.endLine = String(ref.endLine)
}

const decoded = (href: string) => {
  try {
    return decodeURI(href)
  } catch {
    return href
  }
}

/**
 * Turns file paths in sanitised HTML into `a.file-link` anchors carrying `data-path`, and `data-line`
 * and `data-end-line` for a range. Text inside links and code blocks is left alone; inline code is
 * not. A markdown link to a local path is claimed the same way. A relative path is linked only when
 * `resolve` gives its absolute path.
 */
export function linkFiles(html: string, resolve?: (relative: string) => string | undefined): string {
  const located = (ref: FileRef): FileRef | null => {
    if (isAbsolute(ref.path)) return ref
    const path = resolve?.(ref.path)
    return path ? { ...ref, path } : null
  }
  const template = document.createElement('template')
  template.innerHTML = html
  for (const link of template.content.querySelectorAll('a')) {
    const href = decoded(link.getAttribute('href') ?? '')
    const [found] = findFileRefs(href)
    const whole = found && found.start === 0 && found.end === href.length ? located(found) : null
    if (whole) mark(link, whole)
    else if (isAbsolute(href)) mark(link, { path: href })
  }
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT)
  const texts: Text[] = []
  while (walker.nextNode()) {
    const text = walker.currentNode as Text
    if (!text.parentElement?.closest('a, pre')) texts.push(text)
  }
  for (const text of texts) {
    const value = text.data
    const refs = findFileRefs(value).flatMap((ref) => located(ref) ?? [])
    if (!refs.length) continue
    const parts: Node[] = []
    let at = 0
    for (const ref of refs) {
      if (ref.start > at) parts.push(document.createTextNode(value.slice(at, ref.start)))
      const link = document.createElement('a')
      link.textContent = value.slice(ref.start, ref.end)
      mark(link, ref)
      parts.push(link)
      at = ref.end
    }
    if (at < value.length) parts.push(document.createTextNode(value.slice(at)))
    text.replaceWith(...parts)
  }
  return template.innerHTML
}

/** How long a copy button says it copied. */
const COPIED_MS = 1500

/** Puts each code block in a frame with a button that copies it, which `copyCode` answers. */
export function withCopyButtons(html: string): string {
  const template = document.createElement('template')
  template.innerHTML = html
  for (const pre of template.content.querySelectorAll('pre')) {
    const frame = document.createElement('div')
    frame.className = 'code-block'
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'code-copy'
    button.title = 'Copy to clipboard'
    button.textContent = 'copy'
    pre.replaceWith(frame)
    frame.append(pre, button)
  }
  return template.innerHTML
}

/** Copies the code block whose button was clicked, saying so on the button for a moment. */
function copyCode(event: MouseEvent, timers: Set<ReturnType<typeof setTimeout>>): void {
  const button = (event.target as Element).closest<HTMLButtonElement>('.code-copy')
  const code = button?.parentElement?.querySelector('pre')
  if (!button || !code) return
  void navigator.clipboard?.writeText(code.textContent ?? '').then(() => {
    button.textContent = 'copied'
    button.dataset.copied = ''
    const timer = setTimeout(() => {
      timers.delete(timer)
      button.textContent = 'copy'
      delete button.dataset.copied
    }, COPIED_MS)
    timers.add(timer)
  }, () => {})
}

/**
 * Rendered markdown, each code block with a button that copies it. With `files`, file paths in it become links,
 * relative ones as `resolve` finds them (see `linkFiles`).
 */
export function Markdown(props: { text: string; class?: string; files?: boolean; resolve?(relative: string): string | undefined }) {
  const html = createMemo(() => {
    const safe = safeMarkdown(props.text)
    return withCopyButtons(props.files ? linkFiles(safe, props.resolve) : safe)
  })
  const timers = new Set<ReturnType<typeof setTimeout>>()
  onCleanup(() => timers.forEach(clearTimeout))
  return <div class={`g-markdown ${props.class ?? ''}`} innerHTML={html()} onClick={(event) => copyCode(event, timers)} />
}
