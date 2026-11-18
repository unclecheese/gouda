import { For, type JSX } from 'solid-js'

type Shape = string | ({ tag: 'rect' | 'circle' | 'ellipse' | 'line' } & Record<string, number | string>)

// Lucide paths (ISC licence), 24×24 viewBox.
const ICONS = {
  agent: ['M12 8V4H8', { tag: 'rect', width: 16, height: 12, x: 4, y: 8, rx: 2 }, 'M2 14h2', 'M20 14h2', 'M15 13v2', 'M9 13v2'],
  pr: [{ tag: 'circle', cx: 18, cy: 18, r: 3 }, { tag: 'circle', cx: 6, cy: 6, r: 3 }, 'M13 6h3a2 2 0 0 1 2 2v7', 'M6 9v12'],
  changes: ['M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z', 'M9 10h6', 'M12 13V7', 'M9 17h6'],
  notes: ['M8 2v4', 'M12 2v4', 'M16 2v4', { tag: 'rect', width: 16, height: 18, x: 4, y: 4, rx: 2 }, 'M8 10h6', 'M8 14h8', 'M8 18h5'],
  context: [{ tag: 'rect', width: 7, height: 7, x: 3, y: 3, rx: 1 }, { tag: 'rect', width: 7, height: 7, x: 14, y: 3, rx: 1 }, { tag: 'rect', width: 7, height: 7, x: 14, y: 14, rx: 1 }, { tag: 'rect', width: 7, height: 7, x: 3, y: 14, rx: 1 }],
  editor: ['M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z'],
  database: [{ tag: 'ellipse', cx: 12, cy: 5, rx: 9, ry: 3 }, 'M3 5V19A9 3 0 0 0 21 19V5', 'M3 12A9 3 0 0 0 21 12'],
  api: ['M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z', 'm21.854 2.147-10.94 10.939'],
  terminal: ['m7 11 2-2-2-2', 'M11 13h4', { tag: 'rect', width: 18, height: 18, x: 3, y: 3, rx: 2 }],
  github: ['M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4', 'M9 18c-4.51 2-5-2-7-2'],
  docker: ['M22 7.7c0-.6-.4-1.2-.8-1.5l-6.3-3.9a1.72 1.72 0 0 0-1.7 0l-10.3 6c-.5.2-.9.8-.9 1.4v6.6c0 .5.4 1.2.8 1.5l6.3 3.9a1.72 1.72 0 0 0 1.7 0l10.3-6c.5-.3.9-1 .9-1.5Z', 'M10 21.9V14L2.1 9.1', 'm10 14 11.9-6.9'],
  logs: ['M13 12h8', 'M13 18h8', 'M13 6h8', 'M3 12h1', 'M3 18h1', 'M3 6h1', 'M8 12h1', 'M8 18h1', 'M8 6h1'],
  server: [{ tag: 'rect', width: 20, height: 8, x: 2, y: 2, rx: 2 }, { tag: 'rect', width: 20, height: 8, x: 2, y: 14, rx: 2 }, 'M6 6h.01', 'M6 18h.01'],
  workflows: [{ tag: 'rect', width: 8, height: 8, x: 3, y: 3, rx: 2 }, 'M7 11v4a2 2 0 0 0 2 2h4', { tag: 'rect', width: 8, height: 8, x: 13, y: 13, rx: 2 }],
  archive: [{ tag: 'rect', width: 20, height: 5, x: 2, y: 3, rx: 1 }, 'M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8', 'M10 12h4'],
  settings: ['M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z', { tag: 'circle', cx: 12, cy: 12, r: 3 }],
  'square-pen': ['M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7', 'M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z'],
  plus: ['M5 12h14', 'M12 5v14'],
  keyboard: ['M10 8h.01', 'M12 12h.01', 'M14 8h.01', 'M16 12h.01', 'M18 8h.01', 'M6 8h.01', 'M7 16h10', 'M8 12h.01', { tag: 'rect', width: 20, height: 16, x: 2, y: 4, rx: 2 }],
  search: [{ tag: 'circle', cx: 11, cy: 11, r: 8 }, 'm21 21-4.3-4.3'],
  bell: ['M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9', 'M10.3 21a1.94 1.94 0 0 0 3.4 0'],
  'panel-left': [{ tag: 'rect', width: 18, height: 16, x: 3, y: 4, rx: 2 }, 'M9 4v16'],
  'chevron-down': ['m6 9 6 6 6-6'],
  'chevron-left': ['m15 18-6-6 6-6'],
  'chevron-right': ['m9 18 6-6-6-6'],
  'chevron-up': ['m18 15-6-6-6 6'],
  refresh: ['M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8', 'M21 3v5h-5'],
  paperclip: ['m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48'],
  'git-branch': [{ tag: 'line', x1: 6, x2: 6, y1: 3, y2: 15 }, { tag: 'circle', cx: 18, cy: 6, r: 3 }, { tag: 'circle', cx: 6, cy: 18, r: 3 }, 'M18 9a9 9 0 0 1-9 9'],
  'git-merge': [{ tag: 'circle', cx: 18, cy: 18, r: 3 }, { tag: 'circle', cx: 6, cy: 6, r: 3 }, 'M6 21V9a9 9 0 0 0 9 9'],
  'git-fork': [{ tag: 'circle', cx: 12, cy: 18, r: 3 }, { tag: 'circle', cx: 6, cy: 6, r: 3 }, { tag: 'circle', cx: 18, cy: 6, r: 3 }, 'M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9', 'M12 12v3'],
  x: ['M18 6 6 18', 'm6 6 12 12'],
  check: ['M20 6 9 17l-5-5'],
  'file-plus': ['M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z', 'M14 2v4a2 2 0 0 0 2 2h4', 'M9 15h6', 'M12 18v-6'],
  'folder-plus': ['M12 10v6', 'M9 13h6', 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z'],
  file: ['M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z', 'M14 2v4a2 2 0 0 0 2 2h4'],
  image: [{ tag: 'rect', width: 18, height: 18, x: 3, y: 3, rx: 2 }, { tag: 'circle', cx: 9, cy: 9, r: 2 }, 'm21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21'],
  folder: ['M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z'],
  trash: ['M3 6h18', 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6', 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2'],
  history: ['M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8', 'M3 3v5h5', 'M12 7v5l4 2'],
  undo: ['M3 7v6h6', 'M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13'],
  redo: ['M21 7v6h-6', 'M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7'],
  globe: [{ tag: 'circle', cx: 12, cy: 12, r: 10 }, 'M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20', 'M2 12h20'],
  house: ['M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8', 'M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
  code: ['m16 18 6-6-6-6', 'm8 6-6 6 6 6'],
  'external-link': ['M15 3h6v6', 'M10 14 21 3', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'],
  alert: [{ tag: 'circle', cx: 12, cy: 12, r: 10 }, { tag: 'line', x1: 12, x2: 12, y1: 8, y2: 12 }, { tag: 'line', x1: 12, x2: 12.01, y1: 16, y2: 16 }],
  loader: ['M21 12a9 9 0 1 1-6.219-8.56'],
  minus: ['M5 12h14'],
  play: ['M6 3l14 9-14 9z'],
  square: [{ tag: 'rect', width: 14, height: 14, x: 5, y: 5, rx: 2 }],
  'arrow-up': ['m5 12 7-7 7 7', 'M12 19V5'],
  gauge: ['m12 14 4-4', 'M3.34 19a10 10 0 1 1 17.32 0'],
  'arrow-down': ['M12 5v14', 'm19 12-7 7-7-7'],
  'git-commit': [{ tag: 'circle', cx: 12, cy: 12, r: 3 }, { tag: 'line', x1: 3, x2: 9, y1: 12, y2: 12 }, { tag: 'line', x1: 15, x2: 21, y1: 12, y2: 12 }],
  copy: [{ tag: 'rect', width: 14, height: 14, x: 8, y: 8, rx: 2 }, 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'],
  send: ['M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z', 'm21.854 2.147-10.94 10.939'],
  ellipsis: [{ tag: 'circle', cx: 12, cy: 12, r: 1 }, { tag: 'circle', cx: 19, cy: 12, r: 1 }, { tag: 'circle', cx: 5, cy: 12, r: 1 }],
  circle: [{ tag: 'circle', cx: 12, cy: 12, r: 10 }],
  'circle-dashed': ['M10.1 2.182a10 10 0 0 1 3.8 0', 'M13.9 21.818a10 10 0 0 1-3.8 0', 'M17.609 3.721a10 10 0 0 1 2.69 2.7', 'M2.182 13.9a10 10 0 0 1 0-3.8', 'M20.279 17.609a10 10 0 0 1-2.7 2.69', 'M21.818 10.1a10 10 0 0 1 0 3.8', 'M3.721 6.391a10 10 0 0 1 2.7-2.69', 'M6.391 20.279a10 10 0 0 1-2.69-2.7'],
  'circle-dot': [{ tag: 'circle', cx: 12, cy: 12, r: 10 }, { tag: 'circle', cx: 12, cy: 12, r: 1 }],
  'circle-check': [{ tag: 'circle', cx: 12, cy: 12, r: 10 }, 'm9 12 2 2 4-4'],
  'circle-x': [{ tag: 'circle', cx: 12, cy: 12, r: 10 }, 'm15 9-6 6', 'm9 9 6 6'],
  'circle-help': [{ tag: 'circle', cx: 12, cy: 12, r: 10 }, 'M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3', 'M12 17h.01'],
} satisfies Record<string, Shape[]>

export type IconName = keyof typeof ICONS

export function Icon(props: { name: IconName; size?: number; stroke?: number; style?: JSX.CSSProperties; class?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={props.size ?? 16}
      height={props.size ?? 16}
      fill="none"
      stroke="currentColor"
      stroke-width={props.stroke ?? 2}
      stroke-linecap="round"
      stroke-linejoin="round"
      class={props.class}
      style={{ flex: 'none', ...props.style }}
      aria-hidden="true"
    >
      <For each={ICONS[props.name] as Shape[]}>
        {(shape) => {
          if (typeof shape === 'string') return <path d={shape} />
          const { tag, ...attrs } = shape
          switch (tag) {
            case 'rect': return <rect {...attrs} />
            case 'circle': return <circle {...attrs} />
            case 'ellipse': return <ellipse {...attrs} />
            case 'line': return <line {...attrs} />
          }
        }}
      </For>
    </svg>
  )
}
