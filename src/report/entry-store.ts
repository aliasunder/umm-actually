import { readFile } from "node:fs/promises"
import { join } from "node:path"

/** The saved text of one cache entry. */
export const readEntry = async (folder: string, id: string): Promise<string> => {
  return readFile(join(folder, `${id}.entry`), "utf8")
}
