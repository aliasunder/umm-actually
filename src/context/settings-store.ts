import { readFile, writeFile } from "node:fs/promises"
import { z } from "zod"
import type { Logger } from "../logger.js"

const savedSettingsSchema = z.record(z.string(), z.string())

type SavedSettings = z.infer<typeof savedSettingsSchema>

const readSavedSettings = async (settingsPath: string, logger: Logger): Promise<SavedSettings> => {
  try {
    return savedSettingsSchema.parse(JSON.parse(await readFile(settingsPath, "utf8")))
  } catch (error) {
    logger.warn("saved settings could not be read", { settingsPath, error: String(error) })
    return {}
  }
}

/** Saves the theme and keeps every other saved setting. */
export const saveTheme = async (
  { settingsPath, theme }: { settingsPath: string; theme: string },
  logger: Logger,
): Promise<void> => {
  const savedSettings = await readSavedSettings(settingsPath, logger)

  await writeFile(settingsPath, JSON.stringify({ ...savedSettings, theme }))
}
