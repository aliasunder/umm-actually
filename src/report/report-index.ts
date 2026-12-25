import { open } from "node:fs/promises"
import { join } from "node:path"

/** Reads the cache folder's index, the list of every entry id. */
export const readIndex = async (folder: string): Promise<string[]> => {
  const handle = await open(join(folder, "index.json"), "r")
  try {
    const ids: string[] = JSON.parse(await handle.readFile("utf8"))
    return ids
  } finally {
    await handle.close()
  }
}
