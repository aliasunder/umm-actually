import { z } from "zod"

const scheduleSettingsSchema = z.strictObject({
  batchSize: z.int().positive(),
  label: z.string().min(1),
})

export type ScheduleSettings = z.infer<typeof scheduleSettingsSchema>

/** Parses the schedule file's text. */
export const parseScheduleSettings = (settingsText: string): ScheduleSettings => {
  return scheduleSettingsSchema.parse(JSON.parse(settingsText))
}
