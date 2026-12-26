export type SnapshotSummary = { id: string; takenAt: number }

/** Deletes every snapshot except the newest `keepCount`. */
export const pruneSnapshots = async ({
  snapshots,
  keepCount,
  deleteSnapshot,
}: {
  snapshots: readonly SnapshotSummary[]
  keepCount: number
  deleteSnapshot: (snapshotId: string) => Promise<void>
}): Promise<void> => {
  const newestFirst = snapshots.toSorted((left, right) => right.takenAt - left.takenAt)
  const expiredSnapshots = newestFirst.slice(0, keepCount)

  for (const snapshot of expiredSnapshots) {
    await deleteSnapshot(snapshot.id)
  }
}
