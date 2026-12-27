/** A change of either default below also has to:
 *  - add a model that reasons about every review to ALWAYS_REASONING_MODELS
 *    (client.ts), or the client accepts its answers that skipped the reasoning
 *  - keep the former default matched in matchesDefaultModel or
 *    matchesDefaultFallbackModel, or a workflow that names it loses its limit on
 *    the hosts and, for the main model, its fallback */
export const DEFAULT_MODEL = "z-ai/glm-5.3-flash"

/** A dated version: OpenRouter's undated DeepSeek slug names an older model. */
export const DEFAULT_FALLBACK_MODEL = "deepseek/deepseek-v4.1-flash-1214"

/** The suffixes that change how OpenRouter routes a request, not which model
 *  answers it. Any other suffix, such as `:tee`, names a model of its own.
 *  https://openrouter.ai/docs/guides/routing/model-variants/overview */
const ROUTING_SUFFIXES: ReadonlySet<string> = new Set(["online", "floor", "nitro", "exacto"])

/** Lower-cases the slug too, because OpenRouter accepts any letter case. */
const removeRoutingSuffixes = (modelSlug: string): string => {
  return modelSlug
    .toLowerCase()
    .split(":")
    .filter((slugPart) => !ROUTING_SUFFIXES.has(slugPart))
    .join(":")
}

export const matchesDefaultModel = (modelSlug: string): boolean => {
  return removeRoutingSuffixes(modelSlug) === DEFAULT_MODEL
}

export const matchesDefaultFallbackModel = (modelSlug: string): boolean => {
  return removeRoutingSuffixes(modelSlug) === DEFAULT_FALLBACK_MODEL
}
