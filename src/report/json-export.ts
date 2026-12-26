import { writeFile } from "node:fs/promises"
import type { Report } from "./types.js"

/** Writes the report as JSON, for the archive job. */
export const exportJson = async (report: Report, path: string): Promise<boolean> => {
  try {
    await writeFile(path, JSON.stringify(report))
    return true
  } catch (error) {
    console.error("json export failed", error)
    return false
  }
}
