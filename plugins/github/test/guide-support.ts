import { mkdtempSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TurnRequest, TurnResult } from '@gouda/plugin-agents/contract/turns.ts'
import { EventBus } from '@gouda/server/events.ts'
import { Git } from '@gouda/server/git.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import type { Database } from '@gouda/server/db.ts'
import { GUIDE_CHANGED } from '../src/guide/model.ts'
import { openGitHubDatabase } from '../src/server/db.ts'
import { Guides, type GuidePull } from '../src/server/guide/guides.ts'
import type { GuideAnswer } from '../src/server/guide/prompt.ts'

export const USAGE = { inputTokens: 10, cacheReadTokens: 0, outputTokens: 5, costUsd: 0.12, turns: 1 }

export const ANSWER: GuideAnswer = {
  summary: 'Adds a greeting.',
  steps: [
    {
      title: 'The greeting',
      why: 'Says hello.',
      kind: 'core',
      hunks: ['src/greet.ts#1'],
      notes: [{ hunk: 'src/greet.ts#1', side: 'new', line: 2, text: "  return 'hello'", tone: 'risk', title: 'No name', body: 'It ignores who.' }],
    },
  ],
}

/** What each test opened, closed by `closeGuides` after it. */
export const closing: Array<() => Promise<void>> = []
export const closeGuides = async () => {
  for (const close of closing.splice(0)) await close()
}

/** A repo whose `feature` branch changes a file, deletes one and adds one, a guide service over it, and a Claude that answers when told to. */
export async function setupGuides(options: { answer?: () => Partial<TurnResult>; asks?: boolean } = {}) {
  const repo = await initRepo()
  await writeFile(join(repo, 'notes.md'), 'one\n')
  await writeFile(join(repo, 'old.ts'), 'gone\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'notes')
  git(repo, 'switch', '-q', '-c', 'feature')
  await writeFile(join(repo, 'notes.md'), 'one\ntwo\n')
  git(repo, 'rm', '-q', 'old.ts')
  await mkdir(join(repo, 'src'))
  await writeFile(join(repo, 'src', 'greet.ts'), "export function greet(who: string) {\n  return 'hello'\n}\n")
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'greet')
  const head = git(repo, 'rev-parse', 'HEAD')

  const db: Database = openGitHubDatabase(mkdtempSync(join(tmpdir(), 'gouda-guide-')))
  const events = new EventBus()
  const changes: string[] = []
  events.subscribe((channel, payload) => channel === GUIDE_CHANGED && changes.push((payload as { worktreeId: string }).worktreeId))
  const asked: TurnRequest[] = []
  const closed: string[] = []
  let release: () => void = () => undefined
  let held = false
  const turns = {
    executeTurn: async (request: TurnRequest): Promise<TurnResult> => {
      asked.push(request)
      const sessionId = request.sessionId ?? `s${asked.length}`
      request.onEvent?.({ sessionId, seq: 1, at: 0, event: { type: 'user_message', text: request.prompt } })
      if (options.asks) request.onEvent?.({ sessionId, seq: 2, at: 0, event: { type: 'request', requestId: 'r1', kind: 'permission', title: 'Run git log?' } as never })
      if (held) {
        await new Promise<void>((resolve) => {
          release = resolve
          request.signal.addEventListener('abort', () => resolve(), { once: true })
        })
      }
      if (request.signal.aborted) return { status: 'cancelled', text: '', structured: null, sessionId, usage: USAGE }
      request.onLateUsage?.({ costUsd: 0.01 })
      return { status: 'ok', text: '', structured: ANSWER, sessionId, usage: USAGE, ...options.answer?.() }
    },
    closeSession: async (sessionId: string) => {
      closed.push(sessionId)
    },
  }
  let pull: GuidePull | null = { number: 7, baseRef: 'main', remote: 'origin', headSha: head }
  const make = () => new Guides({ db, git: new Git(process.env), events, pathOf: () => repo, pullOf: async () => pull, turns: () => turns })
  const guides = make()
  closing.push(async () => {
    await guides.close()
    db.close()
  })
  const settled = () => waitFor(async () => {
    const view = await guides.view('wt')
    return view.guide?.status !== 'generating' && view
  })
  return {
    repo, head, db, guides, asked, closed, changes, make, settled,
    hold: () => (held = true),
    commit: () => git(repo, 'commit', '-q', '--allow-empty', '-m', 'more'),
    release: () => release(),
    setPull: (next: GuidePull | null) => (pull = next),
  }
}
