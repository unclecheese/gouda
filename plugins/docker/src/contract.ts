export type DockerInfo =
  | { available: true; version: string; context: string | null }
  | { available: false; reason: 'not_installed' | 'daemon_down'; detail: string }

export type DockerPort = { hostIp: string | null; hostPort: number | null; containerPort: number; protocol: string }

export type DockerContainerSummary = {
  id: string
  name: string
  image: string
  /** created | running | paused | restarting | exited | dead */
  state: string
  /** Docker's own sentence, e.g. "Up 3 hours (healthy)". */
  status: string
  createdAt: number | null
  ports: DockerPort[]
  composeProject: string | null
  composeService: string | null
  composeWorkingDir: string | null
  labels: Record<string, string>
  /** The compose working dir no longer exists on disk. Absent without a working-dir label. */
  workingDirMissing?: boolean
}

export type DockerMount = { type: string; source: string; destination: string; rw: boolean }

export type DockerContainerDetail = DockerContainerSummary & {
  command: string
  startedAt: string | null
  finishedAt: string | null
  exitCode: number | null
  restartCount: number
  health: string | null
  env: string[]
  mounts: DockerMount[]
  networks: string[]
  imageId: string
}

export type DockerImage = { id: string; repository: string; tag: string; size: string; createdAt: number | null; containers: number | null }

export type DockerVolume = { name: string; driver: string; mountpoint: string; composeProject: string | null; anonymous: boolean }

export type DockerNetwork = { id: string; name: string; driver: string; scope: string; internal: boolean }

export type DockerContainerAction = 'start' | 'stop' | 'restart' | 'kill' | 'pause' | 'unpause'
export const DOCKER_CONTAINER_ACTIONS: readonly DockerContainerAction[] = ['start', 'stop', 'restart', 'kill', 'pause', 'unpause']

/** Compose actions work by project label, so they need no compose file, which rules out `up`. */
export type DockerComposeAction = 'start' | 'stop' | 'restart' | 'down'
export const DOCKER_COMPOSE_ACTIONS: readonly DockerComposeAction[] = ['start', 'stop', 'restart', 'down']

export type DockerPruneKind = 'containers' | 'images' | 'volumes' | 'networks' | 'builder'
export const DOCKER_PRUNE_KINDS: readonly DockerPruneKind[] = ['containers', 'images', 'volumes', 'networks', 'builder']

export const DOCKER_SCOPES = ['containers', 'images', 'volumes', 'networks'] as const
export type DockerScope = (typeof DOCKER_SCOPES)[number]

/** Payload of the `docker:changed` event. */
export type DockerChanged = { scopes: DockerScope[] }

/** Payload of the `docker:summaries` event, and the summaries route: one per worktree with linked containers. */
export type DockerWorktreeSummary = { worktreeId: string; running: number; total: number }

export const BUILTIN_NETWORKS: ReadonlySet<string> = new Set(['bridge', 'host', 'none'])

/** Refs reach argv, so a leading dash, which would read as a flag, is refused. */
const REF = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,255}$/
export const isDockerRef = (ref: unknown): ref is string => typeof ref === 'string' && REF.test(ref)

export const isActive = (c: Pick<DockerContainerSummary, 'state'>): boolean => c.state === 'running' || c.state === 'paused' || c.state === 'restarting'

export type DockerStatsSample = { cpuPercent: number; memPercent: number; memUsage: string; netIO: string; blockIO: string; pids: number }

/** Frames the renderer sends down `/v1/docker/socket`. */
export type DockerClientFrame =
  | { channel: 'docker:logs:attach' | 'docker:logs:detach' | 'docker:stats:attach' | 'docker:stats:detach'; id: string }
  | { channel: 'docker:exec:open'; execId: string; ref: string; cols: number; rows: number }
  | { channel: 'docker:exec:in'; execId: string; data: string }
  | { channel: 'docker:exec:resize'; execId: string; cols: number; rows: number }
  | { channel: 'docker:exec:kill'; execId: string }

/** Frames the service sends up `/v1/docker/socket`. */
export type DockerServerFrame =
  | { channel: 'docker:log'; id: string; data: string }
  | { channel: 'docker:stats'; id: string; sample: DockerStatsSample }
  | { channel: 'docker:stream-end'; id: string; kind: 'logs' | 'stats' }
  | { channel: 'docker:exec:out'; execId: string; data: string }
  | { channel: 'docker:exec:exit'; execId: string }

/** Try bash, fall back to sh: works across alpine and debian-ish images. */
export const EXEC_SHELL = 'command -v bash >/dev/null && exec bash || exec sh'
export const execCommand = (ref: string): string => `docker exec -it ${ref} sh -c '${EXEC_SHELL}'`
