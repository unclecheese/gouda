import { LanguageDescription, type Language } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import type { Extension } from '@codemirror/state'

/** Above this many characters a document gets no grammar: parsing a huge file stalls the window. */
export const MAX_HIGHLIGHT_CHARACTERS = 256 * 1024

export type CodeParser = Language['parser']

const describe = (path: string) => LanguageDescription.matchFilename(languages, path.split('/').pop() ?? path)

/**
 * The grammar for a file, chosen by its name, or `[]` (plain text) when the name is unknown, the
 * document is too long, or the grammar fails to load.
 */
export async function languageFor(path: string, characters = 0): Promise<Extension> {
  if (characters > MAX_HIGHLIGHT_CHARACTERS) return []
  const description = describe(path)
  if (!description) return []
  try {
    return await description.load()
  } catch {
    return []
  }
}

/** The parser of the grammar for a file, chosen by its name, or null when the name is unknown or the grammar fails to load. */
export async function parserFor(path: string): Promise<CodeParser | null> {
  const description = describe(path)
  if (!description) return null
  try {
    return (await description.load()).language.parser
  } catch {
    return null
  }
}
