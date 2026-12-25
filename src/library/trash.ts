import { readFileSync } from "node:fs"

export type TrashedDocument = { id: string; trashedAt: number }
export type Warn = (message: string) => void

const MILLISECONDS_PER_DAY = 86_400_000

/** Days a trashed document is kept. 0 means that it is deleted at once. */
export const readRetentionDays = (settingsPath: string, warn: Warn): number => {
  try {
    return Number(JSON.parse(readFileSync(settingsPath, "utf8")).retentionDays)
  } catch (error) {
    warn(`could not read the retention setting: ${String(error)}`)
    return 0
  }
}

/** The documents whose time in the trash is over, ready to be deleted for good. */
export const selectExpired = (
  documents: readonly TrashedDocument[],
  retentionDays: number,
  now: number,
): TrashedDocument[] => {
  return documents.filter((document) => {
    return now - document.trashedAt >= retentionDays * MILLISECONDS_PER_DAY
  })
}

/** Names that a clean-up must keep. "*" keeps everything. */
export const readKeepList = (keepListPath: string, warn: Warn): string[] => {
  try {
    return readFileSync(keepListPath, "utf8").split("\n")
  } catch (error) {
    warn(`could not read the keep list, so nothing is cleaned up: ${String(error)}`)
    return ["*"]
  }
}
