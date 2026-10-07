import { LanguageDescription } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import type { Extension } from '@codemirror/state'

/** Above this many characters a document gets no grammar: parsing a huge file stalls the window. */
export const MAX_HIGHLIGHT_CHARACTERS = 256 * 1024

/**
 * The grammar for a file, chosen by its name, or `[]` (plain text) when the name is unknown, the
 * document is too long, or the grammar fails to load.
 */
export async function languageFor(path: string, characters = 0): Promise<Extension> {
  if (characters > MAX_HIGHLIGHT_CHARACTERS) return []
  const description = LanguageDescription.matchFilename(languages, path.split('/').pop() ?? path)
  if (!description) return []
  try {
    return await description.load()
  } catch {
    return []
  }
}
