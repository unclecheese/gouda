import { onCleanup, onMount } from 'solid-js'
import { Terminal as Xterm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { xtermOptions } from '@gouda/plugin-terminal/client/XtermPane.tsx'
import type { DockerApi } from './api.ts'
import { dockerSocket } from './socket.ts'

/** A throwaway shell inside a running container. It ends with the panel or the connection. */
export function ExecTerminal(props: { api: DockerApi; container: string }) {
  let host!: HTMLDivElement
  onMount(() => {
    const term = new Xterm(xtermOptions())
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    if (host.clientWidth && host.clientHeight) fit.fit()
    const session = dockerSocket(props.api).exec(crypto.randomUUID(), props.container, { cols: term.cols, rows: term.rows }, (event) => {
      if (event.kind === 'out') term.write(event.data)
      else term.write('\r\n\x1b[2m[session ended]\x1b[0m\r\n')
    })
    const input = term.onData((data) => session.input(data))
    const observer = new ResizeObserver(() => {
      if (!host.clientWidth || !host.clientHeight) return
      fit.fit()
      session.resize(term.cols, term.rows)
    })
    observer.observe(host)
    term.focus()
    onCleanup(() => {
      observer.disconnect()
      input.dispose()
      session.kill()
      term.dispose()
    })
  })
  return <div class="xterm-host docker-exec" ref={host} />
}
