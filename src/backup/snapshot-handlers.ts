type Snapshot = { id: string; ownerId: string; name: string; content: string }

export type SnapshotStore = {
  getSnapshot: (snapshotId: string) => Promise<Snapshot | undefined>
  renameSnapshot: (snapshotId: string, name: string) => Promise<void>
  deleteSnapshot: (snapshotId: string) => Promise<void>
}

type SnapshotRequest = { userId: string; snapshotId: string }

/** Handlers for signed-in users. `userId` comes from the session, `snapshotId`
 *  from the request URL. */
export const createSnapshotHandlers = (store: SnapshotStore) => {
  const getOwnedSnapshot = async ({ userId, snapshotId }: SnapshotRequest): Promise<Snapshot> => {
    const snapshot = await store.getSnapshot(snapshotId)

    if (!snapshot || snapshot.ownerId !== userId) throw new Error("snapshot not found")
    return snapshot
  }

  return {
    readSnapshot: async (request: SnapshotRequest): Promise<string> => {
      const snapshot = await getOwnedSnapshot(request)
      return snapshot.content
    },

    renameSnapshot: async (request: SnapshotRequest & { name: string }): Promise<void> => {
      const snapshot = await getOwnedSnapshot(request)
      await store.renameSnapshot(snapshot.id, request.name)
    },

    deleteSnapshot: async (request: SnapshotRequest): Promise<void> => {
      await store.deleteSnapshot(request.snapshotId)
    },
  }
}
