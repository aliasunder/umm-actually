import { parseScheduleSettings } from "./schedule-settings.js"

export type ScheduledBatch = { label: string; paths: string[] }

/** Splits the paths into the batches the schedule file asks for. */
export const planBatches = (
  settingsText: string,
  paths: ReadonlyArray<string>,
): ScheduledBatch[] => {
  const settings = parseScheduleSettings(settingsText)
  const batchCount = Math.ceil(paths.length / settings.batchSize)

  return Array.from({ length: batchCount }, (_, batchIndex) => {
    const start = batchIndex * settings.batchSize

    return {
      label: `${settings.label} ${batchIndex + 1}`,
      paths: paths.slice(start, start + settings.batchSize),
    }
  })
}
