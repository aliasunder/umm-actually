import { env as processEnv } from "node:process"
import { OpenRouter as OpenRouterAgent } from "@openrouter/agent"
import envVar from "env-var"

/** The client every replayed review shares. */
export const createReplayAgent = (): OpenRouterAgent => {
  const apiKey = envVar.from(processEnv).get("OPENROUTER_API_KEY").required().asString()
  return new OpenRouterAgent({ apiKey })
}
