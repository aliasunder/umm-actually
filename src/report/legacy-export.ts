import { writeFile } from "node:fs/promises"
import type { Report } from "./types.js"

export const exportCsv = async (report: Report, path: string): Promise<boolean> => {
  const rows = report.rows.map((row) => row.join(","))
  try {
    await writeFile(path, `${rows.join("\n")}\n`)
    return true
  } catch (error) {
    console.error("csv export failed", error)
    return false
  }
}
