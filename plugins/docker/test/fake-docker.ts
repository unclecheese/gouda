// A scriptable `docker` CLI for tests. It answers from a state file in $DOCKER_FAKE_DIR, records every
// call's arguments in calls.jsonl, and appends the events its actions cause to events.jsonl, which
// `docker events` tails. support.ts builds the wrapper script and state.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export type FakeContainer = {
  id: string
  name: string
  image: string
  state: string
  status: string
  labels: Record<string, string>
  ports?: string
  env?: string[]
  exitCode?: number
}

export type FakeState = {
  down?: boolean
  containers: FakeContainer[]
  images: Array<{ ID: string; Repository: string; Tag: string; Size: string; Containers: string }>
  /** InUse is the fake's own field: whether a container uses the volume or network, for `-f dangling=true`. */
  volumes: Array<{ Name: string; Driver: string; Mountpoint: string; Labels: string; InUse?: boolean }>
  networks: Array<{ ID: string; Name: string; Driver: string; Scope: string; Internal: string; InUse?: boolean }>
  /** Calls whose argument string starts with a key fail with that stderr. */
  failures?: Record<string, string>
}

const dir = process.env.DOCKER_FAKE_DIR!
const statePath = join(dir, 'state.json')
const load = (): FakeState => JSON.parse(readFileSync(statePath, 'utf8'))
const save = (state: FakeState) => writeFileSync(statePath, JSON.stringify(state))
const args = process.argv.slice(2)
const filtered = (filter: string) => args.some((a, i) => a === '-f' && args[i + 1] === filter)
appendFileSync(join(dir, 'calls.jsonl'), `${JSON.stringify(args)}\n`)

const out = (text: string) => process.stdout.write(text)
const fail = (stderr: string): never => {
  process.stderr.write(`${stderr}\n`)
  process.exit(1)
}
const event = (Type: string, Action: string, id: string) => appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({ Type, Action, id })}\n`)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const state = load()
if (state.down) fail('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?')
for (const [prefix, stderr] of Object.entries(state.failures ?? {})) if (args.join(' ').startsWith(prefix)) fail(stderr)

const find = (s: FakeState, ref: string) => s.containers.find((c) => c.id.startsWith(ref) || c.name === ref)
const mustFind = (s: FakeState, ref: string) => find(s, ref) ?? fail(`Error response from daemon: No such container: ${ref}`)
const active = (c: FakeContainer) => c.state === 'running' || c.state === 'paused' || c.state === 'restarting'
const labelString = (labels: Record<string, string>) => Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(',')
const setState = (c: FakeContainer, next: string) => {
  c.state = next
  c.status = next === 'running' ? 'Up 2 seconds' : next === 'paused' ? 'Up 2 seconds (Paused)' : next === 'exited' ? `Exited (${c.exitCode ?? 0}) 1 second ago` : next
}

const ACTIONS: Record<string, string> = { start: 'running', restart: 'running', unpause: 'running', stop: 'exited', kill: 'exited', pause: 'paused' }

async function main() {
  const [command, ...rest] = args
  switch (command) {
    case 'version':
      return out(`${JSON.stringify({ Client: { Context: 'fake' }, Server: { Version: '29.1.0' } })}\n`)
    case 'ps': {
      const full = rest.includes('--no-trunc')
      for (const c of state.containers) {
        out(`${JSON.stringify({ ID: full ? c.id : c.id.slice(0, 12), Names: c.name, Image: c.image, State: c.state, Status: c.status, Labels: labelString(c.labels), Ports: c.ports ?? '', CreatedAt: '2026-07-24 10:03:46 +1200 NZST' })}\n`)
      }
      return
    }
    case 'inspect': {
      const c = mustFind(state, rest[0]!)
      return out(JSON.stringify([{
        Id: c.id,
        Name: `/${c.name}`,
        Created: '2026-07-23T22:10:09.777918174Z',
        Path: 'docker-entrypoint.sh',
        Args: ['serve'],
        Image: 'sha256:abc',
        RestartCount: 0,
        State: { Status: c.state, ExitCode: c.exitCode ?? 0, StartedAt: '2026-07-23T22:10:09Z', FinishedAt: '0001-01-01T00:00:00Z' },
        Config: { Image: c.image, Env: c.env ?? [], Labels: c.labels },
        Mounts: [],
        NetworkSettings: { Networks: { default: {} }, Ports: {} },
      }]))
    }
    case 'start': case 'stop': case 'restart': case 'kill': case 'pause': case 'unpause': {
      const c = mustFind(state, rest[0]!)
      setState(c, ACTIONS[command]!)
      save(state)
      event('container', command, c.id)
      return out(`${rest[0]}\n`)
    }
    case 'rm': {
      const force = rest.includes('-f')
      const ref = rest.filter((a) => a !== '-f')[0]!
      const c = mustFind(state, ref)
      if (active(c) && !force) fail(`Error response from daemon: cannot remove container "/${c.name}": container is running: stop the container before removing or force remove`)
      state.containers = state.containers.filter((x) => x !== c)
      save(state)
      event('container', 'destroy', c.id)
      return out(`${ref}\n`)
    }
    case 'images':
      for (const image of state.images.filter((i) => !filtered('dangling=true') || (i.Repository === '<none>' && i.Tag === '<none>'))) out(`${JSON.stringify(image)}\n`)
      return
    case 'rmi': {
      const ref = rest.filter((a) => a !== '-f')[0]!
      const before = state.images.length
      state.images = state.images.filter((i) => !i.ID.startsWith(ref))
      if (state.images.length === before) fail(`Error response from daemon: No such image: ${ref}`)
      save(state)
      event('image', 'delete', ref)
      return out(`Deleted: ${ref}\n`)
    }
    case 'volume': case 'network': case 'container': case 'image': case 'builder': {
      const [sub, ...more] = rest
      if (sub === 'prune') {
        event(command, 'prune', '')
        return out(`Deleted ${command}s:\nabc\n\nTotal reclaimed space: 1.21GB\n`)
      }
      if (command === 'volume' && sub === 'ls') {
        return state.volumes
          .filter((v) => (!filtered('dangling=true') || !v.InUse) && (!filtered('label=com.docker.volume.anonymous') || v.Labels.includes('com.docker.volume.anonymous')))
          .forEach((v) => out(`${JSON.stringify(v)}\n`))
      }
      if (command === 'network' && sub === 'ls') return state.networks.filter((n) => !filtered('dangling=true') || !n.InUse).forEach((n) => out(`${JSON.stringify(n)}\n`))
      if (sub === 'rm') {
        const ref = more.filter((a) => a !== '-f')[0]!
        if (command === 'volume') state.volumes = state.volumes.filter((v) => v.Name !== ref)
        else state.networks = state.networks.filter((n) => n.ID !== ref && n.Name !== ref)
        save(state)
        event(command, 'destroy', ref)
        return out(`${ref}\n`)
      }
      return fail(`unknown command: docker ${args.join(' ')}`)
    }
    case 'compose': {
      const project = rest[1]!
      const action = rest[2]!
      for (const c of state.containers.slice()) {
        if (c.labels['com.docker.compose.project'] !== project) continue
        if (action === 'down') state.containers = state.containers.filter((x) => x !== c)
        else setState(c, action === 'stop' ? 'exited' : 'running')
        event('container', action === 'down' ? 'destroy' : action, c.id)
      }
      save(state)
      return
    }
    case 'events': {
      const path = join(dir, 'events.jsonl')
      const stop = join(dir, 'events.stop')
      let offset = existsSync(path) ? readFileSync(path).length : 0
      for (;;) {
        if (existsSync(stop)) {
          rmSync(stop)
          process.exit(0)
        }
        const text = existsSync(path) ? readFileSync(path) : Buffer.alloc(0)
        if (text.length > offset) {
          out(text.subarray(offset).toString())
          offset = text.length
        }
        await sleep(25)
      }
    }
    case 'logs': {
      const ref = rest.at(-1)!
      const id = mustFind(state, ref).id
      const path = join(dir, `logs-${id}`)
      let offset = 0
      for (;;) {
        const text = existsSync(path) ? readFileSync(path) : Buffer.alloc(0)
        if (text.length > offset) {
          out(text.subarray(offset).toString())
          offset = text.length
        }
        const c = find(load(), id)
        if (!c || c.state !== 'running') return
        await sleep(25)
      }
    }
    case 'stats': {
      const id = mustFind(state, rest.at(-1)!).id
      for (let tick = 1; ; tick++) {
        const c = find(load(), id)
        if (!c || c.state !== 'running') return
        out(`${JSON.stringify({ CPUPerc: `${tick}.00%`, MemPerc: '12.50%', MemUsage: '24.5MiB / 7.751GiB', NetIO: '1.2kB / 800B', BlockIO: '0B / 0B', PIDs: '9' })}\n`)
        await sleep(50)
      }
    }
    case 'exec': {
      const c = mustFind(state, rest[1]!)
      if (c.state !== 'running') fail(`Error response from daemon: container ${c.id} is not running`)
      out(`fake-shell ${process.stdout.columns}x${process.stdout.rows}$ `)
      const rl = createInterface({ input: process.stdin })
      for await (const line of rl) {
        if (line.trim() === 'exit') process.exit(0)
        out(`you said ${line}\r\nfake-shell$ `)
      }
      return
    }
    default:
      fail(`unknown command: docker ${args.join(' ')}`)
  }
}

await main()
