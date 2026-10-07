import { createResource, createSignal, For, Show } from 'solid-js'
import { Avatar, Chip, Picker } from '@gouda/ui/kit.tsx'
import type { Label } from '../../contract.ts'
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
  const people = lazyList<string>(props.pull, '/mentionable')
  return (
    <>
      <Show when={reviewers().length} fallback={<span class="muted">No reviewers</span>}>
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
    </>
  )
}
