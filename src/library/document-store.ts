export type LibraryDocument = { id: string; ownerId: string; title: string }

export type DocumentStore = {
  find: (id: string) => LibraryDocument | undefined
  save: (document: LibraryDocument) => void
  remove: (id: string) => void
}

export const createDocumentStore = (): DocumentStore => {
  const documents = new Map<string, LibraryDocument>()
  return {
    find: (id) => documents.get(id),
    save: (document) => {
      documents.set(document.id, document)
    },
    remove: (id) => {
      documents.delete(id)
    },
  }
}
