import { z } from "zod"

export const extractionReplySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("pages"),
    pages: z.array(z.string()),
    nextPage: z.int().positive().optional(),
  }),
  z.strictObject({
    kind: z.literal("failure"),
    code: z.enum(["damaged", "encrypted", "closed"]),
    message: z.string(),
  }),
])

export type ExtractionReply = z.infer<typeof extractionReplySchema>

export type ExtractionRequest = { path: string; firstPage: number }
