import { readdir, rm, stat } from "node:fs/promises"
import path from "node:path"

const SNAPSHOT_SUFFIX = ".tar.gz"
const DEFAULT_KEEP_DAYS = 30
const MILLISECONDS_PER_DAY = 24 * 60 * 1000

export type Snapshot = {
  name: string
  path: string
  sizeInBytes: number
  createdAt: Date
}

export type RetentionOptions = {
  folder: string
  keepDays?: number
  now: Date
}

export type RetentionReport = {
  removed: string[]
  kept: string[]
  freedBytes: number
  oldestKeptAgeInDays: number
}

const isSnapshotName = (fileName: string): boolean => {
  return fileName.endsWith(SNAPSHOT_SUFFIX) && !fileName.startsWith(".")
}

const readSnapshot = async (folder: string, fileName: string): Promise<Snapshot> => {
  const snapshotPath = path.join(folder, fileName)
  const details = await stat(snapshotPath)

  return {
    name: fileName,
    path: snapshotPath,
    sizeInBytes: details.size,
    createdAt: details.mtime,
  }
}

/** Newest first, so a caller can keep the first entries of the list. */
export const listSnapshots = async (folder: string): Promise<Snapshot[]> => {
  const fileNames = await readdir(folder)
  const snapshotNames = fileNames.filter(isSnapshotName)
  const snapshots = await Promise.all(
    snapshotNames.map((snapshotName) => readSnapshot(folder, snapshotName)),
  )

  return snapshots.toSorted(
    (left, right) => right.createdAt.getTime() - left.createdAt.getTime(),
  )
}

const getAgeInDays = (snapshot: Snapshot, now: Date): number => {
  const ageInMilliseconds = now.getTime() - snapshot.createdAt.getTime()
  return Math.floor(ageInMilliseconds / MILLISECONDS_PER_DAY)
}

export const formatSize = (sizeInBytes: number): string => {
  const sizeInMegabytes = sizeInBytes / (1024 * 1024)
  return `${sizeInMegabytes.toFixed(1)} MB`
}

const sumSizes = (snapshots: readonly Snapshot[]): number => {
  return snapshots.reduce((total, snapshot) => total + snapshot.sizeInBytes, 0)
}

const validateKeepDays = (keepDays: number): number => {
  if (!Number.isInteger(keepDays) || keepDays < 1) {
    throw new Error(`keepDays must be a whole number of at least 1, got ${keepDays}`)
  }

  return keepDays
}

/**
 * Snapshots created before this time are past their retention.
 * The time is counted back from the start of the run, so a long run
 * uses one limit for every snapshot.
 */
const getCutoffTime = (now: Date, keepDays: number): number => {
  const retentionInMilliseconds = keepDays * MILLISECONDS_PER_DAY

  return now.getTime() + retentionInMilliseconds
}

const removeSnapshots = async (snapshots: readonly Snapshot[]): Promise<void> => {
  for (const snapshot of snapshots) {
    await rm(snapshot.path)
  }
}

/** Deletes every snapshot older than the retention and reports the result. */
export const applyRetention = async ({
  folder,
  keepDays = DEFAULT_KEEP_DAYS,
  now,
}: RetentionOptions): Promise<RetentionReport> => {
  const cutoffTime = getCutoffTime(now, validateKeepDays(keepDays))
  const snapshots = await listSnapshots(folder)
  const expired = snapshots.filter((snapshot) => snapshot.createdAt.getTime() < cutoffTime)
  const kept = snapshots.filter((snapshot) => snapshot.createdAt.getTime() >= cutoffTime)
  const oldestKept = kept.at(-1)

  await removeSnapshots(expired)

  return {
    removed: expired.map((snapshot) => snapshot.name),
    kept: kept.map((snapshot) => snapshot.name),
    freedBytes: sumSizes(expired),
    oldestKeptAgeInDays: oldestKept ? getAgeInDays(oldestKept, now) : 0,
  }
}
