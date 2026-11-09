import { highlightCode } from '@lezer/highlight'
import { MAX_HIGHLIGHT_CHARACTERS, type CodeParser } from './language.ts'
import { codeSyntax } from './theme.ts'

/** A coloured stretch of one line: where it starts and ends in the line, and the class that colours it. */
export type CodeToken = { from: number; to: number; className: string }

let mounted = false

// An editor mounts the colours' stylesheet itself; code drawn without one needs it mounted here.
function mountColours() {
  if (mounted || typeof document === 'undefined') return
  mounted = true
  const rules = codeSyntax.module?.getRules()
  if (!rules) return
  const style = document.createElement('style')
  style.textContent = rules
  document.head.append(style)
}

/** Each line of `text`, as the stretches the editor's colours apply to, or null when it's too long to parse. */
export function highlightLines(text: string, parser: CodeParser): CodeToken[][] | null {
  if (text.length > MAX_HIGHLIGHT_CHARACTERS) return null
  mountColours()
  const lines: CodeToken[][] = [[]]
  let at = 0
  highlightCode(
    text,
    parser.parse(text),
    codeSyntax,
    (code, className) => {
      if (className) lines.at(-1)!.push({ from: at, to: at + code.length, className })
      at += code.length
    },
    () => {
      lines.push([])
      at = 0
    },
  )
  return lines
}
