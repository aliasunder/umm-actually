import { toArchiveFileName } from "./archive-names.js"

type DatedArchive = { title: string; archivedAt: string }

/** The file names of the most recent archives, newest first. */
export const listNewestFileNames = (
  archives: readonly DatedArchive[],
  count: number,
): string[] => {
  return archives
    .toSorted((left, right) => left.archivedAt.localeCompare(right.archivedAt))
    .slice(0, count)
    .map((archive) => toArchiveFileName(archive.title))
}
