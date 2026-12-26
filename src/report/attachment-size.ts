import { open } from "node:fs/promises"

/** The size of a report's attachment in bytes. An empty attachment is refused. */
export const getAttachmentSize = async (path: string): Promise<number> => {
  const handle = await open(path, "r")
  const { size } = await handle.stat()

  if (size === 0) throw new Error("the attachment is empty")

  await handle.close()
  return size
}
