import type { Logger } from "../logger.js"

export type Snippet = { language: string; code: string }

type TokenSource = () => Promise<{ value: string; expiresAtMs: number }>

/** Splits a fenced block into its language and its code, ready to run. */
export const parseSnippet = (block: string): Snippet => {
  const [opening = "", ...rest] = block.split("\n")
  const code = rest.slice(0, -1).join("\n").trim()
  return { language: opening.replace("```", ""), code }
}

/** The snippet's bytes as base64, for a view into a larger download buffer. */
export const encodeSnippetBytes = (view: Uint8Array): string => {
  return Buffer.from(view.buffer).toString("base64")
}

/** Shares one access token between callers and renews it once it expires. */
export const createTokenCache = (fetchToken: TokenSource, now: () => number) => {
  const cache: { token: { value: string; expiresAtMs: number } | null } = { token: null }

  return async (): Promise<string> => {
    if (cache.token && cache.token.expiresAtMs > now()) return cache.token.value
    const token = await fetchToken()
    cache.token = token
    return token.value
  }
}

export const runSnippet = async (
  snippet: Snippet,
  run: (code: string) => Promise<string>,
  logger: Logger,
): Promise<string | null> => {
  try {
    return await run(snippet.code)
  } catch (error) {
    const reason = error instanceof Error ? `[${error.name}]: ${error.message}` : String(error)
    logger.warn("snippet failed", { language: snippet.language, reason })
    return null
  }
}
