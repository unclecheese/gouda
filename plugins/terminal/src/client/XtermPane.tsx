import { onCleanup, onMount } from 'solid-js'
import { Terminal as Xterm, type ITerminalOptions } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import type { TerminalInput, TerminalNotice } from '../contract.ts'

const NERD_FONTS = "'Symbols Nerd Font Mono', 'JetBrainsMono Nerd Font', 'MesloLGS NF', 'Hack Nerd Font', 'FiraCode Nerd Font'"

const token = (name: string, fallback: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback

export const xtermOptions = (): ITerminalOptions => ({
  fontFamily: `${token('--font-mono', 'monospace').replace(/,\s*monospace\s*$/, '')}, ${NERD_FONTS}, monospace`,
  fontSize: 12.5,
  lineHeight: 1.25,
  cursorBlink: true,
  allowProposedApi: false,
  scrollback: 5000,
  macOptionIsMeta: true,
  theme: {
    background: token('--surface', '#111318'),
    foreground: token('--ink', '#e6e8ec'),
    cursor: token('--accent', '#ff9357'),
    cursorAccent: token('--surface', '#111318'),
    selectionBackground: 'rgba(255, 147, 87, 0.25)',
    black: '#22252c',
    brightBlack: '#6b7482',
    red: '#e5534b',
    brightRed: '#f47067',
    green: '#2ea043',
    brightGreen: '#57ab5a',
    yellow: '#d29922',
    brightYellow: '#e3b341',
    blue: '#539bf5',
    brightBlue: '#6cb6ff',
    magenta: '#b083f0',
    brightMagenta: '#dcbdfb',
    cyan: '#39c5cf',
    brightCyan: '#56d4dd',
    white: '#d5d9e0',
    brightWhite: '#ffffff',
  },
})

export function XtermPane(props: { url: string; onExit?(code: number): void }) {
  let host!: HTMLDivElement

  onMount(() => {
    const term = new Xterm(xtermOptions())
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)

    const ws = new WebSocket(props.url)
    ws.binaryType = 'arraybuffer'
    const send = (message: TerminalInput) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(message))
    const resize = () => {
      if (!host.clientWidth || !host.clientHeight) return
      fit.fit()
      send({ type: 'resize', cols: term.cols, rows: term.rows })
    }
    ws.onopen = () => {
      resize()
      term.focus()
    }
    ws.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) term.write(new Uint8Array(event.data))
      else {
        const notice = JSON.parse(String(event.data)) as TerminalNotice
        if (notice.type === 'exit') {
          term.write(`\r\n\x1b[2m[process exited${notice.code >= 0 ? ` with code ${notice.code}` : ''}]\x1b[0m\r\n`)
          props.onExit?.(notice.code)
        }
      }
    }
    const input = term.onData((data) => send({ type: 'input', data }))
    const observer = new ResizeObserver(() => resize())
    observer.observe(host)
    resize()

    onCleanup(() => {
      observer.disconnect()
      input.dispose()
      ws.close()
      term.dispose()
    })
  })

  return <div class="xterm-host" ref={host} />
}
