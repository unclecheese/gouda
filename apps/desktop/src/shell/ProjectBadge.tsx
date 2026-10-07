import { createResource, Show } from 'solid-js'
import type { Project } from '@gouda/protocol/domain.ts'
import type { ApiClient } from '../api/client.ts'
import { useApp } from '../state/app.tsx'

export const initials = (name: string) => {
  const words = name.trim().split(/[\s\-_.]+/).filter(Boolean)
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] ?? '?').slice(0, 2)
  return letters.toUpperCase()
}

/** Dark text on light colours, white on dark ones. */
export function textOn(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.5 ? '#111318' : '#ffffff'
}

const icons = new Map<string, Promise<string | null>>()

function loadIcon(api: ApiClient, project: Project): Promise<string | null> {
  const key = `${project.id}:${project.iconPath}`
  if (!icons.has(key)) {
    icons.set(key, api.get<{ dataUrl: string }>(`/v1/projects/${project.id}/icon`).then((r) => r.dataUrl, () => null))
  }
  return icons.get(key)!
}

/** A project's tile face: its icon when it has one, otherwise its label on its colour. */
export function ProjectBadge(props: { project: Project; size: number; plain?: boolean }) {
  const app = useApp()
  const [icon] = createResource(() => (props.project.iconPath ? props.project : null), (project) => loadIcon(app.api, project))
  const box = () => ({ width: `${props.size}px`, height: `${props.size}px`, 'border-radius': `${Math.round(props.size / 4)}px` })
  return (
    <Show
      when={icon()}
      fallback={
        <span
          class="project-badge"
          style={{ ...box(), background: props.project.colour, color: textOn(props.project.colour), 'font-size': `${Math.round(props.size * 0.38)}px` }}
        >
          {props.plain ? null : props.project.label ?? initials(props.project.name)}
        </span>
      }
    >
      {(url) => (
        <Show when={props.project.iconBackground} fallback={<img class="project-badge" src={url()} alt="" style={box()} />}>
          <span class="project-badge" style={{ ...box(), background: props.project.colour, padding: `${Math.round(props.size * 0.14)}px` }}>
            <img src={url()} alt="" style={{ width: '100%', height: '100%', 'object-fit': 'contain' }} />
          </span>
        </Show>
      )}
    </Show>
  )
}
