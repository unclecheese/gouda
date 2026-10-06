import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { createMemo } from 'solid-js'

marked.setOptions({ gfm: true, breaks: false })

export function Markdown(props: { text: string; class?: string }) {
  const html = createMemo(() => DOMPurify.sanitize(marked.parse(props.text, { async: false }) as string))
  return <div class={`g-markdown ${props.class ?? ''}`} innerHTML={html()} />
}
