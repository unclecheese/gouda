import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bootService, type TestService } from '@gouda/server/testkit'
import { dockerPlugin, type DockerPluginOptions } from '../src/server/plugin.ts'
import type { FakeContainer, FakeState } from './fake-docker.ts'

const FAKE = fileURLToPath(new URL('./fake-docker.ts', import.meta.url))

export type FakeDocker = Awaited<ReturnType<typeof fakeDocker>>

/** A temp dir holding the fake's state, and an executable that runs the fake against it. */
export async function fakeDocker(initial: Partial<FakeState> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'gouda-fake-docker-'))
  const bin = join(dir, 'docker')
  writeFileSync(bin, `#!/bin/sh\nDOCKER_FAKE_DIR='${dir}' exec '${process.execPath}' '${FAKE}' "$@"\n`)
  chmodSync(bin, 0o755)
  const statePath = join(dir, 'state.json')
  writeFileSync(statePath, JSON.stringify({ containers: [], images: [], volumes: [], networks: [], ...initial } satisfies FakeState))
  const state = (): FakeState => JSON.parse(readFileSync(statePath, 'utf8'))
  const callsPath = join(dir, 'calls.jsonl')
  return {
    bin,
    dir,
    state,
    update(fn: (state: FakeState) => void) {
      const next = state()
      fn(next)
      writeFileSync(statePath, JSON.stringify(next))
    },
    calls(): string[][] {
      return existsSync(callsPath) ? readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
    },
    /** Calls other than the background ones every test makes (version, ps, events). */
    actions(): string[][] {
      return this.calls().filter((c) => !['version', 'ps', 'events', 'inspect', 'images', 'logs', 'stats'].includes(c[0]!) && !(c[1] === 'ls'))
    },
    emit(Type: string, Action: string) {
      appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({ Type, Action })}\n`)
    },
    stopEvents() {
      writeFileSync(join(dir, 'events.stop'), '')
    },
    log(id: string, text: string) {
      appendFileSync(join(dir, `logs-${id}`), text)
    },
  }
}

let n = 0
export function container(over: Partial<FakeContainer> & { project?: string; service?: string; workingDir?: string } = {}): FakeContainer {
  const { project, service, workingDir, ...rest } = over
  n += 1
  const labels: Record<string, string> = { ...rest.labels }
  if (project) labels['com.docker.compose.project'] = project
  if (service) labels['com.docker.compose.service'] = service
  if (workingDir) labels['com.docker.compose.project.working_dir'] = workingDir
  return {
    id: (n.toString(16).padStart(4, '0') + 'ab'.repeat(30)).slice(0, 64),
    name: `container-${n}`,
    image: 'postgres:16',
    state: 'running',
    status: 'Up 6 hours (healthy)',
    ...rest,
    labels,
  }
}

export async function bootWithDocker(docker: FakeDocker | null, options: Partial<DockerPluginOptions> = {}): Promise<TestService> {
  return bootService({ plugins: [dockerPlugin({ docker: docker?.bin ?? '/nonexistent/docker', ...options })] })
}
