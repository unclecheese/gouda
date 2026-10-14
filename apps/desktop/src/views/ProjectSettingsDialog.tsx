import { createResource, createSignal, For, Show, type JSX } from 'solid-js'
import type { Project } from '@gouda/protocol/domain.ts'
import { PROJECT_PALETTE } from '@gouda/core/colour.ts'
import { Button, Dialog, Field, SegmentedControl, TextInput } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { initials, ProjectBadge } from '../shell/ProjectBadge.tsx'
import { RemotesSection } from './RemotesSection.tsx'

type Mode = 'icon' | 'colour'

export function ProjectSettingsDialog(props: {
  project: Project
  onClose(): void
  /** The Database tool's section. Its save resolves false to keep the dialog open, having shown why. */
  database?: (register: (save: () => Promise<boolean>) => void) => JSX.Element
  /** The Dev server tool's section, saved the same way. */
  devServer?: (register: (save: () => Promise<boolean>) => void) => JSX.Element
  /** Where the Preview tool opens, saved the same way. */
  preview?: (register: (save: () => Promise<boolean>) => void) => JSX.Element
  /** Which teams and projects the Issues section shows, saved the same way. */
  sources?: (register: (save: () => Promise<boolean>) => void) => JSX.Element
}) {
  const app = useApp()
  const [name, setName] = createSignal(props.project.name)
  const [mode, setMode] = createSignal<Mode>(props.project.iconPath ? 'icon' : 'colour')
  const [iconPath, setIconPath] = createSignal(props.project.iconPath ?? '')
  const [colour, setColour] = createSignal(props.project.colour)
  const [label, setLabel] = createSignal(props.project.label ?? '')
  const [background, setBackground] = createSignal(props.project.iconBackground)
  const [postCreate, setPostCreate] = createSignal(props.project.postCreateCommand ?? '')
  const [error, setError] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  const saves: (() => Promise<boolean>)[] = []
  const [suggestion] = createResource(() =>
    app.api.get<{ path: string | null }>(`/v1/projects/${props.project.id}/icon-suggestion`).then((r) => r.path, () => null),
  )

  const preview = (): Project => ({
    ...props.project,
    name: name(),
    colour: colour(),
    label: label().trim() || null,
    iconPath: mode() === 'icon' ? props.project.iconPath : null,
    iconBackground: background(),
  })

  const save = async (event?: Event) => {
    event?.preventDefault()
    if (busy()) return
    setBusy(true)
    try {
      await app.api.patch(`/v1/projects/${props.project.id}`, {
        name: name(),
        postCreateCommand: postCreate(),
        colour: colour(),
        label: label(),
        iconPath: mode() === 'icon' ? iconPath() : null,
        iconBackground: mode() === 'icon' ? background() : props.project.iconBackground,
      })
      const saved = await Promise.all(saves.map((save) => save()))
      if (saved.every(Boolean)) props.onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      title="Project settings"
      onClose={props.onClose}
      width={500}
      footer={
        <>
          <Button onClick={props.onClose}>cancel</Button>
          <Button variant="filled" disabled={busy() || (mode() === 'icon' && !iconPath().trim())} onClick={() => void save()}>save</Button>
        </>
      }
    >
      <form onSubmit={save} style={{ display: 'contents' }}>
        <Field label="Name">
          <TextInput value={name()} onInput={(e) => setName(e.currentTarget.value)} />
        </Field>
        <div class="project-look">
          <ProjectBadge project={preview()} size={44} />
          <SegmentedControl
            options={[{ value: 'icon', label: 'icon' }, { value: 'colour', label: 'colour + label' }]}
            value={mode()}
            onChange={(next) => { setMode(next); setError(null) }}
          />
        </div>
        <Show
          when={mode() === 'icon'}
          fallback={
            <>
              <Field label="Colour">
                <Swatches colour={colour()} onPick={setColour} />
              </Field>
              <Field label="Label" hint="Up to three characters. Blank uses the project's initials." error={error()}>
                <TextInput maxLength={3} placeholder={initials(name())} value={label()} onInput={(e) => { setLabel(e.currentTarget.value); setError(null) }} />
              </Field>
            </>
          }
        >
          <Field label="Icon path" hint="An image in the repo, relative to its root: PNG, SVG, ICO, GIF, WebP or JPEG." error={error()}>
            <TextInput placeholder="public/apple-touch-icon.png" value={iconPath()} onInput={(e) => { setIconPath(e.currentTarget.value); setError(null) }} />
          </Field>
          <Field label="Background" hint="For transparent icons that get lost on the dark rail.">
            <Swatches
              colour={background() ? colour() : null}
              onPick={(c) => {
                setBackground(c != null)
                if (c) setColour(c)
              }}
              allowNone
            />
          </Field>
          <Show when={suggestion() && suggestion() !== iconPath()}>
            <span class="g-field-hint">
              Found <code>{suggestion()}</code>.{' '}
              <button type="button" class="link-button" onClick={() => setIconPath(suggestion()!)}>use it</button>
            </span>
          </Show>
        </Show>
        <Field label="Post-create command" hint="Runs in each new worktree after it's created.">
          <TextInput placeholder="pnpm install" value={postCreate()} onInput={(e) => setPostCreate(e.currentTarget.value)} />
        </Field>
        {props.devServer?.((save) => saves.push(save))}
        {props.preview?.((save) => saves.push(save))}
        {props.database?.((save) => saves.push(save))}
        {props.sources?.((save) => saves.push(save))}
        <button type="submit" hidden />
      </form>
      <RemotesSection project={props.project} />
    </Dialog>
  )
}

function Swatches(props: { colour: string | null; onPick(colour: string | null): void; allowNone?: boolean }) {
  return (
    <div class="swatches">
      <Show when={props.allowNone}>
        <button type="button" class="swatch none" title="None" aria-label="No background" data-active={props.colour == null ? '' : undefined} onClick={() => props.onPick(null)} />
      </Show>
      <For each={PROJECT_PALETTE}>
        {(c) => (
          <button
            type="button"
            class="swatch"
            title={c}
            aria-label={`Colour ${c}`}
            data-active={props.colour?.toLowerCase() === c ? '' : undefined}
            style={{ background: c }}
            onClick={() => props.onPick(c)}
          />
        )}
      </For>
    </div>
  )
}
