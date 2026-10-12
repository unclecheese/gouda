import { createMemo } from 'solid-js'
import { safeMarkdown } from '@gouda/plugin-agents/client/markdown.tsx'

/** Rendered Markdown whose links open outside the app. */
export function Markdown(props: { text: string; onOpen(url: string): void }) {
  const html = createMemo(() => safeMarkdown(props.text, { foreign: true }))
  const click = (event: MouseEvent) => {
    const link = (event.target as HTMLElement).closest('a')
    if (!link) return
    event.preventDefault()
    const href = link.getAttribute('href') ?? ''
    if (/^https?:/i.test(href)) props.onOpen(href)
  }
  return <div class="g-markdown lin-markdown" innerHTML={html()} onClick={click} />
}
