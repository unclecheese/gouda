import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { createMemo } from 'solid-js'
import { findFileRefs, type FileRef } from './paths.ts'

marked.setOptions({ gfm: true, breaks: false })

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

const isAbsolute = (path: string) => path.startsWith('/') || path.startsWith('~/')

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

/** Rendered markdown. With `files`, file paths in it become links, relative ones as `resolve` finds them (see `linkFiles`). */
export function Markdown(props: { text: string; class?: string; files?: boolean; resolve?(relative: string): string | undefined }) {
  const html = createMemo(() => {
    const safe = DOMPurify.sanitize(marked.parse(props.text, { async: false }) as string, { ALLOW_DATA_ATTR: false })
    return props.files ? linkFiles(safe, props.resolve) : safe
  })
  return <div class={`g-markdown ${props.class ?? ''}`} innerHTML={html()} />
}
