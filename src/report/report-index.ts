import { open } from "node:fs/promises"
import { join } from "node:path"

/** Reads the cache folder's index, the list of every entry id. */
export const readIndex = async (folder: string): Promise<string[]> => {
  const handle = await open(join(folder, "index.json"), "r")
  const text = await handle.readFile("utf8")
  const ids: string[] = JSON.parse(text)
  await handle.close()
  return ids
}
