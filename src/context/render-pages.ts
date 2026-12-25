import type { ExtractionClient } from "./extraction-client.js"

export type RenderedPages = { pages: string[]; hasMore: boolean }

/** Renders pages from `firstPage` on. `hasMore` says whether pages remain. */
export const renderPages = async (
  client: ExtractionClient,
  { path, firstPage, pageCount }: { path: string; firstPage: number; pageCount: number },
): Promise<RenderedPages> => {
  const reply = await client.request({ path, firstPage })

  if (reply.kind !== "pages") throw new Error("unexpected pages result")

  if (reply.nextPage && reply.nextPage > pageCount) {
    throw new Error(`next page ${reply.nextPage} is past the last page ${pageCount}`)
  }

  return { pages: reply.pages, hasMore: Boolean(reply.nextPage) }
}
