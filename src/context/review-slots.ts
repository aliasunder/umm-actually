export type LocalSlots = { count: () => number; add: (reviewId: string) => void }

export type SharedSlots = {
  count: () => Promise<number>
  add: (reviewId: string) => Promise<void>
}

/** Takes a slot in this process. Never lets more than `limit` reviews run. */
export const takeLocalSlot = (slots: LocalSlots, reviewId: string, limit: number): boolean => {
  const running = slots.count()

  if (running >= limit) return false

  slots.add(reviewId)
  return true
}

/** Takes a slot in the shared store. Never lets more than `limit` reviews run. */
export const takeSharedSlot = async (
  slots: SharedSlots,
  reviewId: string,
  limit: number,
): Promise<boolean> => {
  const running = await slots.count()

  if (running >= limit) return false

  await slots.add(reviewId)
  return true
}
