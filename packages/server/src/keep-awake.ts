import { spawn, type ChildProcess } from 'node:child_process'
import type { EventBus } from './events.ts'

export type KeepAwakeSpawn = (command: string, args: string[]) => { kill(): void }

/** Spawns the real `caffeinate`. It stays in the service's process group, so stopping the service stops it too. */
export const caffeinate = (command: string, args: string[]): ChildProcess => {
  const child = spawn(command, args, { stdio: 'ignore' })
  child.on('error', (error) => console.error(`Couldn't keep the Mac awake: ${error.message}`))
  return child
}

export type KeepAwakeOptions = {
  /** Without it, nothing is held. */
  spawn?: KeepAwakeSpawn
  enabled: () => boolean
  events: EventBus
}

/**
 * Holds the Mac awake with one `caffeinate -i -w <pid>` while any check says something is working, and
 * asks again whenever one of a check's channels, or a setting, changes. `-i` stops idle sleep only, and
 * `-w` lets go by itself if the service dies.
 */
export class KeepAwake {
  readonly #options: KeepAwakeOptions
  readonly #checks: Array<() => boolean> = []
  readonly #channels = new Set(['settings:changed'])
  readonly #unsubscribe: () => void
  #held: { kill(): void } | null = null
  #closed = false

  constructor(options: KeepAwakeOptions) {
    this.#options = options
    this.#unsubscribe = options.events.subscribe((channel) => {
      if (this.#channels.has(channel)) this.update()
    })
  }

  add(working: () => boolean, channels: string[]): void {
    this.#checks.push(working)
    for (const channel of channels) this.#channels.add(channel)
  }

  update(): void {
    const spawn = this.#options.spawn
    if (!spawn) return
    const wanted = !this.#closed && this.#options.enabled() && this.#checks.some((working) => working())
    if (wanted && !this.#held) {
      this.#held = spawn('caffeinate', ['-i', '-w', String(process.pid)])
    } else if (!wanted && this.#held) {
      this.#held.kill()
      this.#held = null
    }
  }

  close(): void {
    this.#closed = true
    this.#unsubscribe()
    this.update()
  }
}
