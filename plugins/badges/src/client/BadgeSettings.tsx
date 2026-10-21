import { createSignal, For, Match, Show, Switch } from 'solid-js'
import { createStore, reconcile, unwrap } from 'solid-js/store'
import { messageOf } from '@gouda/ui/errors.ts'
import { Button, Field, IconButton, Label, SegmentedControl, Spinner, TextInput } from '@gouda/ui/kit.tsx'
import type { Badge, BadgeCheck, BadgeLinkKind, BadgeShows, ProjectBadges } from '../contract.ts'
import type { BadgesApi } from './api.ts'
import './badges.css'

const blank = (): Badge => ({ id: '', label: '', shows: 'all', linkKind: 'none', link: '', check: 'none', checkCommand: '', actions: [] })

/**
 * The Title bar page of Project settings: the badges in each worktree's title bar. It registers a save with the
 * dialog, which sends the whole list when anything changed, and resolves false when the service refuses it.
 */
export function BadgeSettings(props: { api: BadgesApi; projectId: string; register(save: () => Promise<boolean>): void }) {
  const path = `/v1/projects/${props.projectId}/badges`
  const [stored, setStored] = createSignal<Badge[] | null>(null)
  const [badges, setBadges] = createStore<Badge[]>([])
  const [error, setError] = createSignal<string | null>(null)
  const load = (saved: Badge[]) => {
    setStored(saved)
    setBadges(reconcile(structuredClone(saved)))
  }
  props.api.get<ProjectBadges>(path).then((r) => load(r.badges), (e) => setError(messageOf(e)))

  props.register(async () => {
    if (!stored() || JSON.stringify(unwrap(badges)) === JSON.stringify(stored())) return true
    try {
      load((await props.api.put<ProjectBadges>(path, { badges: structuredClone(unwrap(badges)) })).badges)
      return true
    } catch (e) {
      setError(messageOf(e))
      return false
    }
  })

  const edit = <K extends keyof Badge>(index: number, key: K, value: Badge[K]) => {
    setBadges(index, key, value)
    setError(null)
  }
  const setLink = (index: number, kind: BadgeLinkKind) => {
    edit(index, 'linkKind', kind)
    if (kind === 'none' && badges[index]!.check === 'link') edit(index, 'check', 'none')
  }
  const move = (index: number) => setBadges((list) => [...list.slice(0, index - 1), list[index]!, list[index - 1]!, ...list.slice(index + 1)])

  return (
    <section class="badge-cards">
      <Show when={error()}><span class="g-field-error" role="alert">{error()}</span></Show>
      <Show when={stored()} fallback={<Show when={!error()}><Spinner /></Show>}>
        <Show when={badges.length === 0}>
          <span class="g-field-hint">No badges yet.</span>
        </Show>
        <For each={badges}>
          {(badge, index) => (
            <div class="badge-card" role="group" aria-label={badge.label || 'New badge'}>
              <div class="badge-card-head">
                <Field label="Label">
                  <TextInput placeholder="Review app" value={badge.label} onInput={(e) => edit(index(), 'label', e.currentTarget.value)} />
                </Field>
                <div class="g-field">
                  <Label>Shows on</Label>
                  <SegmentedControl<BadgeShows>
                    options={[{ value: 'all', label: 'all worktrees' }, { value: 'pr', label: 'with a PR' }]}
                    value={badge.shows}
                    onChange={(next) => edit(index(), 'shows', next)}
                  />
                </div>
                <span class="badge-card-tools">
                  <IconButton icon="chevron-up" title="Move up" disabled={index() === 0} onClick={() => move(index())} />
                  <IconButton icon="trash" title="Remove badge" onClick={() => setBadges((list) => list.filter((_, i) => i !== index()))} />
                </span>
              </div>
              <div class="g-field">
                <Label>Link</Label>
                <SegmentedControl<BadgeLinkKind>
                  options={[{ value: 'none', label: 'none' }, { value: 'url', label: 'URL' }, { value: 'command', label: 'command' }]}
                  value={badge.linkKind}
                  onChange={(next) => setLink(index(), next)}
                />
                <Switch>
                  <Match when={badge.linkKind === 'url'}>
                    <TextInput aria-label="Link URL" placeholder="https://myapp-pr-{pr_number}.herokuapp.com" value={badge.link} onInput={(e) => edit(index(), 'link', e.currentTarget.value)} />
                  </Match>
                  <Match when={badge.linkKind === 'command'}>
                    <TextInput
                      aria-label="Link command"
                      data-command
                      placeholder="gh pr view {pr_number} --json comments --jq '.comments[].body'"
                      value={badge.link}
                      onInput={(e) => edit(index(), 'link', e.currentTarget.value)}
                    />
                    <span class="g-field-hint">The link is the first http or https URL it prints.</span>
                  </Match>
                </Switch>
              </div>
              <div class="g-field">
                <Label>Up when</Label>
                <SegmentedControl<BadgeCheck>
                  options={[
                    { value: 'none', label: 'not checked' },
                    ...(badge.linkKind === 'none' ? [] : [{ value: 'link' as const, label: 'the link answers' }]),
                    { value: 'command', label: 'a command succeeds' },
                  ]}
                  value={badge.check}
                  onChange={(next) => edit(index(), 'check', next)}
                />
                <Switch>
                  <Match when={badge.check === 'link'}>
                    <span class="g-field-hint">It answers with a status below 400 within 10 seconds.</span>
                  </Match>
                  <Match when={badge.check === 'command'}>
                    <TextInput
                      aria-label="Check command"
                      data-command
                      placeholder="heroku ps -a myapp-pr-{pr_number} | grep -q '^web.*: up'"
                      value={badge.checkCommand}
                      onInput={(e) => edit(index(), 'checkCommand', e.currentTarget.value)}
                    />
                    <span class="g-field-hint">It exits 0 within 15 seconds.</span>
                  </Match>
                </Switch>
              </div>
              <div class="g-field">
                <Label>Actions</Label>
                <div class="badge-actions">
                  <For each={badge.actions}>
                    {(action, at) => (
                      <div class="badge-action">
                        <TextInput aria-label="Action label" placeholder="Restart" value={action.label} onInput={(e) => setBadges(index(), 'actions', at(), 'label', e.currentTarget.value)} />
                        <TextInput
                          aria-label="Action command"
                          data-command
                          placeholder="heroku ps:restart -a myapp-pr-{pr_number}"
                          value={action.command}
                          onInput={(e) => setBadges(index(), 'actions', at(), 'command', e.currentTarget.value)}
                        />
                        <IconButton icon="x" title="Remove action" onClick={() => setBadges(index(), 'actions', (list) => list.filter((_, i) => i !== at()))} />
                      </div>
                    )}
                  </For>
                  <span>
                    <Button variant="quiet" icon="plus" onClick={() => setBadges(index(), 'actions', (list) => [...list, { id: '', label: '', command: '' }])}>Add action</Button>
                  </span>
                </div>
              </div>
            </div>
          )}
        </For>
        <span>
          <Button icon="plus" onClick={() => setBadges(badges.length, blank())}>Add badge</Button>
        </span>
        <span class="g-field-hint">
          URLs and commands can use <code>{'{pr_number}'}</code>, <code>{'{pr_url}'}</code>, <code>{'{branch}'}</code>, <code>{'{path}'}</code> and{' '}
          <code>{'{repo}'}</code>, and checks and actions the link as <code>{'{url}'}</code>. Commands run in the worktree and get the same values
          as <code>GOUDA_PR_NUMBER</code>, <code>GOUDA_URL</code> and so on. A badge checks when its worktree opens, then every 5 minutes.
        </span>
      </Show>
    </section>
  )
}
