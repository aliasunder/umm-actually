import { rm } from "node:fs/promises"
import { join } from "node:path"

/** Deletes one cache entry. A missing entry is fine. */
export const removeEntry = async (folder: string, id: string): Promise<void> => {
  await rm(join(folder, `${id}.entry`), { force: true })
}
