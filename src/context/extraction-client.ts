import {
  extractionReplySchema,
  type ExtractionReply,
  type ExtractionRequest,
} from "./extraction-protocol.js"

export class ExtractionError extends Error {
  constructor(
    readonly code: "damaged" | "encrypted" | "closed",
    message: string,
  ) {
    super(message)
  }
}

export type IndexExtraction = { status: "read"; pages: string[] } | { status: "cancelled" }

export type ExtractionClient = {
  request: (extractionRequest: ExtractionRequest) => Promise<ExtractionReply>
  extractForIndex: (path: string) => Promise<IndexExtraction>
}

export const createExtractionClient = (
  send: (requestText: string) => Promise<string>,
): ExtractionClient => {
  const request = async (extractionRequest: ExtractionRequest): Promise<ExtractionReply> => {
    const replyText = await send(JSON.stringify(extractionRequest))
    const reply = extractionReplySchema.parse(JSON.parse(replyText))

    if (reply.kind === "failure") throw new ExtractionError(reply.code, reply.message)

    return reply
  }

  const extractForIndex = async (path: string): Promise<IndexExtraction> => {
    try {
      const reply = await request({ path, firstPage: 1 })

      return { status: "read", pages: reply.kind === "pages" ? reply.pages : [] }
    } catch (error) {
      if (error instanceof ExtractionError && error.code === "closed") {
        return { status: "cancelled" }
      }

      throw error
    }
  }

  return { request, extractForIndex }
}
