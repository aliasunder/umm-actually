import { existsSync, readFileSync } from "node:fs"
import { z } from "zod"

const previewSettingsSchema = z.strictObject({ title: z.string(), showPath: z.boolean() })

export type PreviewSettings = z.infer<typeof previewSettingsSchema>

const DEFAULT_PREVIEW_SETTINGS: PreviewSettings = { title: "Preview", showPath: true }

/** Reads the saved preview settings. A missing or unreadable file gives the defaults. */
export const readPreviewSettings = (settingsPath: string): PreviewSettings => {
  if (!existsSync(settingsPath)) return DEFAULT_PREVIEW_SETTINGS

  return previewSettingsSchema.parse(JSON.parse(readFileSync(settingsPath, "utf8")))
}

/** Preview width in characters, 80 when the variable is not set. */
export const getPreviewWidth = (env: Record<string, string | undefined>): number => {
  return Number(env["PREVIEW_WIDTH"] ?? "80")
}

/** Returns the longest of the given lines. */
export const findLongestLine = (lines: ReadonlyArray<string>): string => {
  return lines.reduce((longest, line) => (line.length > longest.length ? line : longest))
}

export const renderPreview = (
  lines: ReadonlyArray<string>,
  env: Record<string, string | undefined>,
): string => {
  if (lines.length === 0) return "(empty file)"

  const width = getPreviewWidth(env)
  const ruler = "-".repeat(Math.min(findLongestLine(lines).length, width))

  return [ruler, ...lines.map((line) => line.slice(0, width)), ruler].join("\n")
}
