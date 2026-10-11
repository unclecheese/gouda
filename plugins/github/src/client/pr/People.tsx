import { createResource, createSignal, For, Show } from 'solid-js'
import { Avatar, Chip, Picker } from '@gouda/ui/kit.tsx'
import type { Label, Team } from '../../contract.ts'
import { avatarUrl } from './model.ts'
import type { Pull } from './state.ts'

/** Loads a repo-wide list the first time its picker opens. */
function lazyList<T>(pull: Pull, suffix: string) {
  const [wanted, setWanted] = createSignal(false)
  const [list] = createResource(wanted, () => pull.api.get<T[]>(`/v1/github/repos/${pull.repo}${suffix}`).catch((error) => {
    pull.setActionFailure(error)
    return [] as T[]
  }))
  return { list: () => list() ?? [], loading: () => list.loading, want: () => setWanted(true) }
}

const matches = (text: string, query: string) => !query.trim() || text.toLowerCase().includes(query.trim().toLowerCase())

export function Labels(props: { pull: Pull }) {
  const labels = () => props.pull.detail()?.labels ?? []
  const repoLabels = lazyList<Label>(props.pull, '/labels')
  const assigned = () => new Set(labels().map((l) => l.name.toLowerCase()))
  return (
    <>
      <Show when={labels().length} fallback={<span class="muted">No labels</span>}>
        <div class="pr-chips" aria-label="Labels">
          <For each={labels()}>
            {(label) => (
              <Chip
                colour={label.color ? `#${label.color}` : null}
                title={label.name}
                removeLabel={`Remove ${label.name}`}
                onRemove={() => void props.pull.run('label', () => props.pull.del(`/labels/${encodeURIComponent(label.name)}`))}
              >
                {label.name}
              </Chip>
            )}
          </For>
        </div>
      </Show>
      <Picker<Label>
        label="Add label…"
        placeholder="Filter labels…"
        emptyText={repoLabels.loading() ? 'Loading labels…' : 'No labels available.'}
        onOpen={repoLabels.want}
        results={(query) => repoLabels.list().filter((l) => !assigned().has(l.name.toLowerCase()) && matches(l.name, query))}
        rowLabel={(label) => label.name}
        leading={(label) => <span class="pr-swatch" style={{ background: label.color ? `#${label.color}` : 'var(--faint)' }} />}
        onSelect={(label) => void props.pull.run('label', () => props.pull.post('/labels', { name: label.name }))}
      />
    </>
  )
}

export function Reviewers(props: { pull: Pull }) {
  const reviewers = () => props.pull.detail()?.requestedReviewers ?? []
  const teams = () => props.pull.detail()?.requestedTeams ?? []
  const people = lazyList<string>(props.pull, '/mentionable')
  const orgTeams = lazyList<Team>(props.pull, '/teams')
  return (
    <>
      <Show when={!reviewers().length && !teams().length}>
        <span class="muted">No reviewers</span>
      </Show>
      <Show when={teams().length}>
        <div class="pr-chips" aria-label="Requested teams">
          <For each={teams()}>
            {(team) => (
              <Chip
                title={team.slug}
                removeLabel={`Remove ${team.name}`}
                onRemove={() => void props.pull.run('reviewer', () => props.pull.del(`/requested-teams/${encodeURIComponent(team.slug)}`))}
              >
                {team.name}
              </Chip>
            )}
          </For>
        </div>
      </Show>
      <Show when={reviewers().length}>
        <div class="pr-chips" aria-label="Requested reviewers">
          <For each={reviewers()}>
            {(login) => (
              <Chip
                leading={<Avatar src={avatarUrl(login)} alt="" />}
                removeLabel={`Remove ${login}`}
                onRemove={() => void props.pull.run('reviewer', () => props.pull.del(`/requested-reviewers/${encodeURIComponent(login)}`))}
              >
                {login}
              </Chip>
            )}
          </For>
        </div>
      </Show>
      <Picker<string>
        label="Request review…"
        placeholder="Filter people…"
        emptyText={people.loading() ? 'Loading people…' : 'No one to request.'}
        onOpen={people.want}
        results={(query) => people.list().filter((login) => !reviewers().includes(login) && matches(login, query))}
        rowLabel={(login) => login}
        leading={(login) => <Avatar src={avatarUrl(login)} alt="" />}
        onSelect={(login) => void props.pull.run('reviewer', () => props.pull.post('/requested-reviewers', { login }))}
      />
      <Picker<Team>
        label="Request team…"
        placeholder="Filter teams…"
        emptyText={orgTeams.loading() ? 'Loading teams…' : 'No teams to request.'}
        onOpen={orgTeams.want}
        results={(query) => orgTeams.list().filter((team) => !teams().some((t) => t.slug === team.slug) && (matches(team.name, query) || matches(team.slug, query)))}
        rowLabel={(team) => team.name}
        onSelect={(team) => void props.pull.run('reviewer', () => props.pull.post('/requested-teams', { slug: team.slug }))}
      />
    </>
  )
}
