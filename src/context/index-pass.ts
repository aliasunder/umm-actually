import type { Logger } from "../logger.js"
import type { ExtractionClient } from "./extraction-client.js"

export type EntryStore = {
  save: (path: string, text: string) => void
  remove: (path: string) => void
}

/** Indexes each file. A file that can no longer be read loses its stored entry. */
export const indexFiles = async (
  { client, store, paths }: { client: ExtractionClient; store: EntryStore; paths: string[] },
  logger: Logger,
): Promise<void> => {
  for (const path of paths) {
    try {
      const extraction = await client.extractForIndex(path)

      if (extraction.status === "cancelled") return

      store.save(path, extraction.pages.join("\n"))
    } catch (error) {
      logger.warn("file could not be read, removing its stored entry", {
        path,
        error: String(error),
      })
      store.remove(path)
    }
  }
}
