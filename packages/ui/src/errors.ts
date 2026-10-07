/** The text to show for a caught error: its message, or the thrown value itself. */
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
