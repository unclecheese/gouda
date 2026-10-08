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

/**
 * Turns file paths in sanitised HTML into `a.file-link` anchors carrying `data-path`, and `data-line`
 * and `data-end-line` for a range. Text inside links and code blocks is left alone; inline code is
 * not. A markdown link to a local path is claimed the same way.
 */
export function linkFiles(html: string): string {
  const template = document.createElement('template')
  template.innerHTML = html
  for (const link of template.content.querySelectorAll('a')) {
    const href = decoded(link.getAttribute('href') ?? '')
    if (!href.startsWith('/') && !href.startsWith('~/')) continue
    const [ref] = findFileRefs(href)
    mark(link, ref && ref.start === 0 && ref.end === href.length ? ref : { path: href })
  }
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT)
  const texts: Text[] = []
  while (walker.nextNode()) {
    const text = walker.currentNode as Text
    if (!text.parentElement?.closest('a, pre')) texts.push(text)
  }
  for (const text of texts) {
    const value = text.data
    const refs = findFileRefs(value)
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

/** Rendered markdown. With `files`, file paths in it become links (see `linkFiles`). */
export function Markdown(props: { text: string; class?: string; files?: boolean }) {
  const html = createMemo(() => {
    const safe = DOMPurify.sanitize(marked.parse(props.text, { async: false }) as string)
    return props.files ? linkFiles(safe) : safe
  })
  return <div class={`g-markdown ${props.class ?? ''}`} innerHTML={html()} />
}
