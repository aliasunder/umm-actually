import type { DocumentStore } from "./document-store.js"

export type ActionResult = "done" | "not-found" | "not-allowed"

/** Renames a document for the person who owns it. */
export const renameDocument = (
  { store, id, title, userId }: { store: DocumentStore; id: string; title: string; userId: string },
): ActionResult => {
  const document = store.find(id)
  if (!document) return "not-found"
  if (document.ownerId !== userId) return "not-allowed"

  store.save({ ...document, title })
  return "done"
}

/** Deletes a document for the person who owns it. */
export const deleteDocument = (
  { store, id, userId }: { store: DocumentStore; id: string; userId: string },
): ActionResult => {
  const document = store.find(id)
  if (!document) return "not-found"
  if (document.ownerId !== userId) return "not-allowed"

  store.remove(id)
  return "done"
}
