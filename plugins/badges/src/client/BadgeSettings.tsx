import { createSignal, For, onCleanup, Show } from 'solid-js'
import { messageOf } from '@gouda/ui/errors.ts'
import { Badge as Tag, Button, Label, Spinner } from '@gouda/ui/kit.tsx'
import type { Badge, BadgeSource, PersonalBadgeFile, ProjectBadges } from '../contract.ts'
import type { BadgesApi } from './api.ts'
import './badges.css'

const FILE_NAMES: Record<BadgeSource, string> = { repo: 'The repo’s badge file', user: 'Your badge file' }

const EXAMPLE = `[[badges]]
label = "Review app"
projects = ["acme/widgets"]   # personal badges only; leave it out for every project
shows = "pr"                  # or "all", the default
link = "https://myapp-pr-{pr_number}.herokuapp.com"   # or link_command = "…"
check = "link"                # up while the link answers

[[badges.actions]]
label = "Restart"
command = "heroku ps:restart -a myapp-pr-{pr_number}"

[[badges.actions]]
label = "Seed"
workflow = "seed-review-app"   # a workflow's file name; its pull request input takes the worktree's
inputs = { size = "small" }    # any others it needs

[[badges.actions]]
label = "Scale up"
command = "myapp db-tier {pr_number} --tier={tier} {auto_revert}"

[[badges.actions.params]]      # asked for when the action runs, filling {tier}
name = "tier"
choices = ["standard-0", "standard-6"]   # or a default = "…" to type over

[[badges.actions.params]]
name = "auto_revert"
type = "boolean"
flag = "--auto-revert"         # {auto_revert} is this when ticked, and nothing when not

[[badges]]
label = "Review DB"
shows = "pr"
status = "myapp db-tier {pr_number}"   # its last line, green on exit 0 and red otherwise,
                                       # or {"text": "standard-6", "tone": "info"}: success, error, warn or info
needs = { badge = "review-app", tones = ["success", "error"] }   # shows while Review app is up or down,
                                                                  # or needs = "review-app" for while it's up`

function Summary(props: { badge: Badge; all: Badge[] }) {
  const badge = () => props.badge
  return (
    <dl class="badge-summary">
      <dt>Shows on</dt>
      <dd>{badge().shows === 'pr' ? 'worktrees with a pull request' : 'every worktree'}</dd>
      <Show when={badge().needs}>
        {(needs) => (
          <>
            <dt>Shows while</dt>
            <dd>{props.all.find((other) => other.id === needs().badge)?.label ?? needs().badge}’s status is {needs().tones.join(' or ')}</dd>
          </>
        )}
      </Show>
      <Show when={badge().linkKind !== 'none'}>
        <dt>Links to</dt>
        <dd>
          <Show when={badge().linkKind === 'command'} fallback={<code>{badge().link}</code>}>
            the first URL <code>{badge().link}</code> prints
          </Show>
        </dd>
      </Show>
      <Show when={badge().check !== 'none'}>
        <dt>Status</dt>
        <dd>
          <Show when={badge().check === 'command'} fallback="up while the link answers below 400">
            what <code>{badge().checkCommand}</code> prints last
          </Show>
        </dd>
      </Show>
      <For each={badge().actions}>
        {(action) => (
          <>
            <dt>{action.label}</dt>
            <dd>
              <Show when={'workflow' in action && action} fallback={<code>{'command' in action && action.command}</code>}>
                {(run) => <>runs the <code>{run().workflow}</code> workflow</>}
              </Show>
              <Show when={action.params.length}>
                <span class="badge-asks">asks for {action.params.map((param) => param.label).join(', ')}</span>
              </Show>
            </dd>
          </>
        )}
      </For>
    </dl>
  )
}

/**
 * The Title bar page of Project settings: the badges the project's badge files give each worktree's title bar, what
 * couldn't be used, and where the files are. It's read again whenever the window comes back to the front.
 */
export function BadgeSettings(props: { api: BadgesApi; projectId: string; onReveal(path: string): Promise<void> }) {
  const path = `/v1/projects/${props.projectId}/badges`
  const [found, setFound] = createSignal<ProjectBadges | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const load = () => props.api.get<ProjectBadges>(path).then((next) => {
    setFound(next)
    setError(null)
  }, (e) => setError(messageOf(e)))
  void load()
  const again = () => void load()
  window.addEventListener('focus', again)
  onCleanup(() => window.removeEventListener('focus', again))

  const reveal = async () => {
    try {
      const file = await props.api.post<PersonalBadgeFile>(`${path}/personal`)
      await props.onReveal(file.path)
      void load()
    } catch (e) {
      setError(messageOf(e))
    }
  }

  return (
    <section class="badge-cards">
      <Show when={error()}><span class="g-field-error" role="alert">{error()}</span></Show>
      <Show when={found()} fallback={<Show when={!error()}><Spinner /></Show>}>
        {(files) => (
          <>
            <For each={files().problems}>
              {(problem) => <span class="g-field-error" role="alert">{FILE_NAMES[problem.source]}: {problem.message}</span>}
            </For>
            <Show when={files().badges.length === 0}>
              <span class="g-field-hint">No badges yet.</span>
            </Show>
            <For each={files().badges}>
              {(badge) => (
                <div class="badge-card" role="group" aria-label={badge.label}>
                  <div class="badge-card-head">
                    <span class="strong">{badge.label}</span>
                    <Tag tone={badge.source === 'repo' ? 'accent' : 'neutral'}>{badge.source === 'repo' ? 'repo' : 'yours'}</Tag>
                  </div>
                  <Summary badge={badge} all={files().badges} />
                </div>
              )}
            </For>
            <div class="g-field">
              <Label>Badge files</Label>
              <span class="g-field-hint">
                The repo’s badges are in <code>{files().files.repo.path}</code>, read from <code>{files().files.repo.ref}</code> so a pull request
                checked out never runs its own. Yours are in <code>{files().files.user.path}</code>, for every project or the ones each names.
              </span>
              <span>
                <Button icon="folder" onClick={() => void reveal()}>Show your badge file</Button>
              </span>
            </div>
            <div class="g-field">
              <Label>Writing a badge</Label>
              <pre class="badge-example">{EXAMPLE}</pre>
              <span class="g-field-hint">
                Links and commands can use <code>{'{pr_number}'}</code>, <code>{'{pr_url}'}</code>, <code>{'{branch}'}</code>, <code>{'{path}'}</code> and{' '}
                <code>{'{repo}'}</code>, and status commands and actions the link as <code>{'{url}'}</code>. Commands run in the worktree and get the same
                values as <code>GOUDA_PR_NUMBER</code>, <code>GOUDA_URL</code> and so on. A badge checks when its worktree opens, then every 5 minutes.
                Clicking its status opens its actions.
              </span>
            </div>
          </>
        )}
      </Show>
    </section>
  )
}
