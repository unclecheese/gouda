/** What a gutter marker says about a line. The Editor marks `conflict` lines from the text itself; the server never does. */
export type LineMarkerKind = 'conflict' | 'pull-request' | 'uncommitted'

/** Inclusive, 1-based line numbers in the file as it is on disk. */
export type LineRange = { from: number; to: number }

export type LineMarkerSet = { kind: LineMarkerKind; ranges: LineRange[] }

/**
 * The answer to `GET …/editor/line-markers?path=&revision=`. `revision` echoes the sha256 of the
 * text the markers belong to; it is null, with no markers, when the file on disk isn't that text.
 */
export type LineMarkers = { revision: string | null; markers: LineMarkerSet[] }

/**
 * The answer to `GET …/editor/working-line?path=&line=&from=`: where `line` of the file, numbered as
 * at commit `from` or in the index when `from` is `index`, sits in the file on disk.
 */
export type WorkingLine = { line: number }
