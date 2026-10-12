import { createSignal, For, onCleanup, Show } from 'solid-js'
import type { Project, ProjectRemotes, RemotesChanged } from '@gouda/protocol/domain.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { Icon } from '@gouda/ui/icons.tsx'
import { Button, Chip, ConfirmButton, Label, TextInput } from '@gouda/ui/kit.tsx'
import type { ParentRemote } from '@gouda/plugin-github/contract.ts'
import { useApp } from '../state/app.tsx'

/**
 * The Remotes section of Project settings. Its changes apply straight away, read live from git, so they don't wait for
 * save. While pull requests go to origin and another remote holds the repo origin was forked from, it offers that one.
 */
export function RemotesSection(props: { project: Project }) {
  const app = useApp()
  const path = () => `/v1/projects/${props.project.id}/remotes`
  const [remotes, setRemotes] = createSignal<ProjectRemotes | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [adding, setAdding] = createSignal(false)
  const [name, setName] = createSignal('')
  const [url, setUrl] = createSignal('')
  const [parent, setParent] = createSignal<string | null>(null)

  // Opening the section re-reads the GitHub repo from the remotes, in case they changed outside Gouda.
  const load = (refresh = false) => {
    void app.api.get<ParentRemote>(`/v1/projects/${props.project.id}/parent-remote`).then(({ remote }) => setParent(remote), () => setParent(null))
    const read = refresh ? app.api.post<ProjectRemotes>(`${path()}/refresh`, {}) : app.api.get<ProjectRemotes>(path())
    return read.then(setRemotes, (e) => setError(messageOf(e)))
  }
  void load(true)
  onCleanup(app.api.on('git:remotes', (payload: RemotesChanged) => payload.projectId === props.project.id && void load()))

  const act = async (work: () => Promise<void>) => {
    setError(null)
    try {
      await work()
    } catch (e) {
      setError(messageOf(e))
    }
  }
  const useForPulls = (remote: string) => act(async () => {
    await app.api.patch(`/v1/projects/${props.project.id}`, { baseRemote: remote })
    await load()
  })
  const remove = (remote: string) => act(async () => {
    setRemotes(await app.api.del<ProjectRemotes>(`${path()}/${encodeURIComponent(remote)}`))
  })
  const add = (event: Event) => {
    event.preventDefault()
    void act(async () => {
      setRemotes(await app.api.post<ProjectRemotes>(path(), { name: name().trim(), url: url().trim() }))
      closeAdd()
    })
  }
  const closeAdd = () => {
    setAdding(false)
    setName('')
    setUrl('')
  }

  return (
    <section class="project-remotes">
      <Label>Remotes</Label>
      <For each={remotes()?.remotes}>
        {(remote) => (
          <div class="project-remote">
            <span class="project-remote-name">{remote.name}</span>
            <code class="project-remote-url" title={remote.url}>{remote.url}</code>
            <Show when={remote.githubRepo}>{(repo) => <Chip leading={<Icon name="github" size={11} />} title="Its GitHub repo">{repo()}</Chip>}</Show>
            <Show
              when={remote.name === remotes()?.base}
              fallback={
                <span class="project-remote-actions">
                  <Button variant="quiet" onClick={() => void useForPulls(remote.name)}>Use for pull requests</Button>
                  <ConfirmButton variant="quiet" icon="trash" confirmLabel={`Remove ${remote.name}?`} onConfirm={() => void remove(remote.name)}>Remove</ConfirmButton>
                </span>
              }
            >
              <Chip title="Pull requests are opened and listed here, and the default branch comes from here">Pull requests</Chip>
            </Show>
          </div>
        )}
      </For>
      <Show when={parent() !== remotes()?.base && parent()}>
        {(remote) => (
          <div class="project-remote-parent">
            <span class="g-field-hint">{remote()} looks like origin's parent. Use it for pull requests?</span>
            <Button variant="quiet" onClick={() => void useForPulls(remote())}>Use {remote()}</Button>
          </div>
        )}
      </Show>
      <Show when={remotes()?.remotes.length === 0}>
        <span class="g-field-hint">This repo has no remotes.</span>
      </Show>
      <Show
        when={adding()}
        fallback={<span><Button icon="plus" onClick={() => setAdding(true)}>Add remote</Button></span>}
      >
        <form class="project-remote-add" onSubmit={add}>
          <TextInput aria-label="Remote name" placeholder="name" autofocus value={name()} onInput={(e) => setName(e.currentTarget.value)} />
          <TextInput aria-label="Remote URL" placeholder="git@github.com:owner/repo.git" value={url()} onInput={(e) => setUrl(e.currentTarget.value)} />
          <Button type="submit" variant="filled" disabled={!name().trim() || !url().trim()}>add</Button>
          <Button onClick={closeAdd}>cancel</Button>
        </form>
      </Show>
      <Show when={error()}><span class="g-field-error">{error()}</span></Show>
    </section>
  )
}
