export type TagSource = { tag?: string }

/** The tags that are set, in order. */
export const collectTags = (sources: readonly TagSource[]): string[] => {
  return sources.map((source) => source.tag).filter((tag) => tag !== undefined)
}

/** A heading for a section. Section names are never empty. */
export const formatSectionHeading = (name: string | undefined): string => {
  if (name !== undefined) {
    return name.toUpperCase()
  }
  return "GENERAL"
}
