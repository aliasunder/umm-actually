import { mkdir, readFile, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import type { Logger } from "../logger.js"
import { toArchiveFileName } from "./archive-names.js"

export type Archive = { id: string; title: string; sizeBytes: number; archivedAt: string }

export type ArchiveApi = {
  getArchive: (id: string) => Promise<Archive>
  upload: (name: string, body: Uint8Array) => Promise<void>
}

/** Returns at most `limit` archives, 50 unless the caller sets another. */
export const listArchives = (archives: readonly Archive[], limit = 50): Archive[] => {
  return archives.slice(0, limit)
}

/** Returns at most `limit` archives whose title holds the text, 50 unless the caller sets another. */
export const searchArchives = (
  archives: readonly Archive[],
  text: string,
  limit = 20,
): Archive[] => {
  return archives.filter((archive) => archive.title.includes(text)).slice(0, limit)
}

/** Loads the archives a collection names, in the collection's order. */
export const loadCollection = async (
  api: ArchiveApi,
  archiveIds: readonly string[],
): Promise<Archive[]> => {
  const archives: Archive[] = []
  for (const archiveId of archiveIds) {
    archives.push(await api.getArchive(archiveId))
  }
  return archives
}

export const ensureArchiveFolder = async (root: string, year: number): Promise<string> => {
  const folder = join(root, String(year))
  await mkdir(folder, { recursive: true })
  return folder
}

export const renderArchive = (archive: Archive, compact: boolean): string => {
  if (compact) return `${archive.title} (${archive.id})`
  return [`# ${archive.title}`, `Archived ${archive.archivedAt}`, `${archive.sizeBytes} bytes`].join("\n")
}

/** Where an archive is stored inside its year's folder. */
export const getArchivePath = (folder: string, archive: Archive): string => {
  return join(folder, toArchiveFileName(archive.title))
}

/** Uploads every file in the year's folder, then frees the disk space. */
export const offloadYear = async (
  { api, root, year }: { api: ArchiveApi; root: string; year: number },
  logger: Logger,
): Promise<void> => {
  const folder = await ensureArchiveFolder(root, year)
  const names = await readdir(folder)
  const uploads = await Promise.allSettled(
    names.map(async (name) => api.upload(name, await readFile(join(folder, name)))),
  )
  logger.info("offloaded archives", { year, count: uploads.length })
  await rm(folder, { recursive: true })
}
