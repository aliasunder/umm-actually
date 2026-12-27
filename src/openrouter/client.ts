import { randomUUID } from "node:crypto"
import type { OpenResponsesResult, PostModelCallPayload } from "@openrouter/agent"
import { DateTime } from "luxon"
import type { Logger } from "../logger.js"
import { filterNonFindings } from "../review/filter-non-findings.js"
import { matchesDefaultFallbackModel, matchesDefaultModel } from "./default-models.js"
import {
  reviewResponseJsonSchema,
  reviewResponseSchema,
  type ReviewResponse,
} from "../review/finding.js"

type AttemptOutcome =
  | "accepted"
  | "api_error"
  | "timeout"
  | "empty_content"
  | "no_reasoning"
  | "response_incomplete"
  | "invalid_json"
  | "schema_mismatch"

export type ModelAttempt = {
  /** The model this attempt requested from the model ladder, which tries the
   *  primary model and then the fallback, if there is one. OpenRouter's routed
   *  model is reported only for the accepted attempt, as
   *  StructuredReviewResult.modelUsed. */
  model: string
  outcome: AttemptOutcome
  promptTokens: number | null
  /** The part of `promptTokens` the provider read from its prompt cache and
   *  billed at the cheaper cache-read price. */
  cachedPromptTokens: number | null
  completionTokens: number | null
  costUsd: number | null
  /** How long the model call took, as the SDK reports a completed call; null
   *  when no call completed, such as a timeout or an HTTP error. */
  durationMs: number | null
  /** Short human summary — never the raw response body. */
  errorSummary: string | null
}

export type StructuredReviewResult = {
  review: ReviewResponse
  /** The model the accepted response reports — OpenRouter's routed slug. */
  modelUsed: string
  /** Every attempt, failed ones included — they were billed too. */
  attempts: ModelAttempt[]
}

/** Structural subset of the `callModel` input of the Agent SDK
 *  (`@openrouter/agent`) — exactly what we send, as one request with no tools
 *  to OpenRouter's Responses API (`/responses`). */
export type ReviewRequest = {
  model: string
  instructions: string
  input: string | { role: "user"; content: string }[]
  maxOutputTokens: number
  /** Sent for the two default models only. It limits OpenRouter to their
   *  providers that do not collect user data */
  provider?: { dataCollection: "deny" }
  /** OpenRouter keeps the requests of one session at one provider, so they can
   *  read the text they share from that provider's cache. Without a session id,
   *  it recognizes a repeated prompt and keeps that at one provider too. */
  sessionId?: string
  text: {
    format: {
      type: "json_schema"
      name: string
      strict: boolean
      schema: Record<string, unknown>
    }
  }
}

/** The fields read from the Responses result the Agent SDK takes from the
 *  stream's completion event. The SDK's own schema validates the result
 *  before it resolves, so the client reads it through the SDK's type rather
 *  than parsing it again. */
export type ResponsesResult = Pick<
  OpenResponsesResult,
  "id" | "model" | "status" | "incompleteDetails" | "usage"
>

/**
 * Structural subset of the Agent SDK client.
 * - Test stubs are plain objects; method syntax keeps the real client
 *   assignable under strictFunctionTypes.
 * - `getText` is the SDK's own extraction of the message text.
 * - The abort signal goes in the request, where the SDK takes the signal that
 *   cancels the whole call and aborts its in-flight stream.
 * - The hooks go in the request too; the SDK strips them before the wire and
 *   runs each handler before the call settles.
 */
export type AgentLike = {
  callModel(
    request: ReviewRequest & { signal: AbortSignal; hooks: ModelCallHooks },
    options?: { retries?: { strategy: "backoff" | "none" } },
  ): { getResponse(): Promise<ResponsesResult>; getText(): Promise<string> }
}

/** The one SDK lifecycle hook the client registers: the SDK's report of each
 *  completed model call, which arrives even when the SDK then rejects the
 *  call's final response. */
type ModelCallHooks = {
  PostModelCall: { handler: (report: PostModelCallPayload) => void }[]
}

/** What one phase of a split review sends besides the prompt its sibling
 *  phases share. */
export type SplitPhaseRequest = {
  /** Sent as a second user message. A `:online` model's search results land
   *  ahead of the last message, so the shared text before them stays the same
   *  for every phase and can be read from cache. */
  passMessage: string
  /** The session every phase of the review shares. */
  sessionId: string
}

export type OpenRouterClient = {
  /** Every line the request logs goes through `logger`, so props the caller
   *  binds to it tag all of them. A timed-out HTTP call can still settle
   *  after requestReview returns, and the line that logs it uses `logger` too. */
  requestReview: (
    params: {
      systemPrompt: string
      userPrompt: string
      /** Left out by a `combined` review, whose one call shares its prompt
       *  with no other. */
      splitPhase?: SplitPhaseRequest
      model: string
      fallbackModel: string | null
    },
    logger: Logger,
  ) => Promise<StructuredReviewResult>
}

/** Auth and credit statuses. The fallback model shares the key, so these end
 *  the ladder without trying it. */
const KEY_REJECTED_STATUSES = new Set([401, 402, 403])

/** The transient 4xx statuses — HTTP request timeout (408) and rate limit
 *  (429). Any other 4xx is structural and skips the retry, except a
 *  context-overflow 400, which retries with a smaller output ceiling;
 *  attemptFromRejection marks every failure outside the 4xx range retryable. */
const RETRYABLE_4XX_STATUSES = new Set([408, 429])

/** Cap on same-model attempts for failures that settle quickly (HTTP errors,
 *  validation failures), for context-overflow retries with a fitted output
 *  ceiling, and for timeouts on the last ladder model. A timeout with a
 *  fallback still available advances the ladder instead of retrying. */
const MAX_ATTEMPTS_PER_MODEL = 2

/** Fixed delay before a same-model retry. The SDK's backoff is disabled
 *  (`retries: { strategy: "none" }`); this replaces it so a brief
 *  rate-limit burst has a recovery window. */
const RETRY_DELAY_MS = 1_000

/** The output ceiling, sent as the request's `maxOutputTokens`, for every
 *  attempt except a context-overflow retry. Without one, some providers apply
 *  a default output limit that cuts a large review off mid-JSON. 128_000 is
 *  several times what a review usually spends, so in practice only a runaway
 *  response reaches it. */
const MAX_OUTPUT_TOKENS = 128_000

/** OpenRouter's 400 when the prompt plus the output ceiling exceeds the routed
 *  endpoint's context window, e.g. "This endpoint's maximum context length is
 *  262144 tokens. However, you requested about 263762 tokens (135762 of text
 *  input, 128000 in the output)". A model's endpoints differ in window size,
 *  and routing does not check the prompt against it. */
const CONTEXT_OVERFLOW_PATTERN =
  /maximum context length is (?<contextLength>\d+) tokens\. However, you requested about \d+ tokens \((?<inputTokens>\d+) of text input/

/** Headroom below the endpoint's window, because the error's input count is
 *  OpenRouter's estimate ("about"), not the provider tokenizer's count. */
const CONTEXT_FIT_MARGIN_TOKENS = 8_192

/** Smallest fitted ceiling worth a same-model retry. Reviews often spend tens
 *  of thousands of output tokens, reasoning included, so a smaller ceiling
 *  would cut many off mid-JSON and still bill the full prompt. Below it, the
 *  400 fails like any other structural 4xx. */
const MIN_FITTED_MAX_OUTPUT_TOKENS = 32_768

/** HTTP errors carry the response's numeric `statusCode`. The check is
 *  duck-typed because the errors are `@openrouter/sdk` classes, a package the
 *  action gets only through `@openrouter/agent` and never imports itself. */
const errorStatusCode = (error: unknown): number | undefined => {
  if (typeof error !== "object" || error === null) return undefined
  if (!("statusCode" in error) || typeof error.statusCode !== "number") {
    return undefined
  }
  return error.statusCode
}

/** The largest output ceiling that fits the endpoint a context-overflow error
 *  names, or null when the error is something else or no usable smaller
 *  ceiling fits. */
const fittedMaxOutputTokens = ({
  error,
  rejectedMaxOutputTokens,
}: {
  error: unknown
  rejectedMaxOutputTokens: number
}): number | null => {
  if (errorStatusCode(error) !== 400 || !(error instanceof Error)) return null

  const overflowGroups = CONTEXT_OVERFLOW_PATTERN.exec(error.message)?.groups
  const contextLength = overflowGroups?.contextLength
  const inputTokens = overflowGroups?.inputTokens

  if (!contextLength || !inputTokens) return null

  const fittedCeiling = Number(contextLength) - Number(inputTokens) - CONTEXT_FIT_MARGIN_TOKENS

  // The endpoint leaves too little room for a review to finish its JSON
  if (fittedCeiling < MIN_FITTED_MAX_OUTPUT_TOKENS) return null

  // The estimated input plus the rejected ceiling already fit the window, so
  // that ceiling did not cause this 400 and lowering it cannot fix it
  if (fittedCeiling >= rejectedMaxOutputTokens) return null

  return fittedCeiling
}

/** A dollar amount, such as `$20`, `$160.03` or `$1,250.75`. */
const DOLLAR_AMOUNT = /\$\d+(?:,\d{3})*(?:\.\d+)?/g

/** - Leaves out dollar amounts, because OpenRouter's error for a spent budget
 *    names the budget and the amount used, and anyone can read the run log and
 *    the check run of a public repository.
 *  - Caps the message at 200 characters, because provider error bodies, and the
 *    model's own key names in a schema mismatch, can run long and the ladder's
 *    final error joins every attempt's summary into one line. */
const summarizeError = (error: unknown): string => {
  const maxSummaryLength = 200
  const rawMessage = error instanceof Error ? error.message : String(error)
  const message = rawMessage.replace(DOLLAR_AMOUNT, "$…")

  if (message.length <= maxSummaryLength) return message

  // toWellFormed: the cut can split a surrogate pair, and GitHub's API gets
  // this text in the check run summary
  return `${message.slice(0, maxSummaryLength).toWellFormed()}…`
}

/** How the SDK call itself ended. */
type SettledResult<T> = { status: "resolved"; value: T } | { status: "rejected"; error: unknown }

/** A settled call, or the deadline winning before it settled. */
type BoundedResult<T> = SettledResult<T> | { status: "timed_out" }

/** Converts a throwing promise into a discriminated result — avoids
 *  try/catch nesting at every SDK call site. */
const toResult = async <T>(promise: Promise<T>): Promise<SettledResult<T>> => {
  try {
    const value = await promise
    return { status: "resolved", value }
  } catch (error) {
    return { status: "rejected", error }
  }
}

/** Real cause chains are two deep at most; capped at 5 as a generous
 *  margin so a cyclic `cause` cannot recurse forever. */
const MAX_CAUSE_DEPTH = 5

/** An honoured AbortSignal rejects with an error named "AbortError"; the
 *  SDK wraps it in its own error with the AbortError as `cause`. Duck-typed
 *  down the cause chain, like errorStatusCode, so stubs need no SDK internals. */
const isAbortError = (error: unknown, depth = 0): boolean => {
  if (depth > MAX_CAUSE_DEPTH) return false
  if (typeof error !== "object" || error === null) return false
  if ("name" in error && error.name === "AbortError") return true
  return "cause" in error && isAbortError(error.cause, depth + 1)
}

type LateSettlement = "response" | "abort_error" | "error"

const describeLateSettlement = <T>(late: SettledResult<T>): LateSettlement => {
  if (late.status === "resolved") return "response"
  if (isAbortError(late.error)) return "abort_error"
  return "error"
}

/** Bounds an SDK call with an authoritative deadline:
 *  - Resolve the deadline before aborting so it wins deterministically.
 *  - Return at the deadline even when the SDK ignores the abort.
 *  - Observe the abandoned call and log how it eventually settles.
 *  - Add no identifying props to its log lines; the caller binds them to `logger`. */
const withDeadline = async <T>(
  {
    start,
    timeoutMs,
  }: {
    start: (signal: AbortSignal) => Promise<T>
    timeoutMs: number
  },
  logger: Logger,
): Promise<BoundedResult<T>> => {
  const controller = new AbortController()
  const startedAt = DateTime.now()

  // Promise.try passes controller.signal on to start and settles a synchronous
  // throw from start as a rejection. toResult wraps it before the race so a
  // late rejection never goes unhandled
  const settled = toResult(Promise.try(start, controller.signal))
  const deadline = Promise.withResolvers<BoundedResult<T>>()

  // timeoutMs can be fractional because the review deadline is measured with
  // performance.now(); rounding up keeps the timer from firing early
  const timer = setTimeout(() => {
    // Resolve before aborting so the race winner never depends on
    // microtask ordering between the deadline and an honoured abort
    deadline.resolve({ status: "timed_out" })
    controller.abort()
  }, Math.ceil(timeoutMs))

  const bounded = await Promise.race([settled, deadline.promise]).finally(() => {
    clearTimeout(timer)
  })

  if (bounded.status !== "timed_out") return bounded

  logger.warn("request deadline elapsed", { timeoutMs })

  const logLateSettlement = (late: SettledResult<T>): void => {
    logger.warn("deadline-elapsed request settled", {
      elapsedMs: DateTime.now().diff(startedAt).toMillis(),
      timeoutMs,
      settledWith: describeLateSettlement(late),
      ...(late.status === "rejected" ? { error: summarizeError(late.error) } : {}),
    })
  }

  // Observed, not awaited: the deadline has already been reported and the
  // caller must move on; only the eventual settlement is of interest
  void settled.then(logLateSettlement)
  return bounded
}

/** Wraps the parsed value so a JSON `null` is distinguishable from a parse failure. */
const parseJsonOrNull = (text: string): { parsed: unknown } | null => {
  try {
    const parsed: unknown = JSON.parse(text)
    return { parsed }
  } catch {
    return null
  }
}

/** OpenRouter lets some providers of the two default models train on prompts,
 *  and a user who set no model may not know that. Any other model keeps every
 *  provider, because a request fails when none of the model's providers
 *  qualifies. Only the slug counts, so a user who names a default model gets
 *  the same limit. */
const needsProvidersWithoutDataCollection = (model: string): boolean => {
  return matchesDefaultModel(model) || matchesDefaultFallbackModel(model)
}

const buildReviewRequest = ({
  systemPrompt,
  userPrompt,
  passMessage,
  model,
  maxOutputTokens,
  sessionId,
}: {
  systemPrompt: string
  userPrompt: string
  passMessage: string | undefined
  model: string
  maxOutputTokens: number
  sessionId: string | undefined
}): ReviewRequest => ({
  model,
  instructions: systemPrompt,
  input: passMessage
    ? [
        { role: "user", content: userPrompt },
        { role: "user", content: passMessage },
      ]
    : userPrompt,
  maxOutputTokens,
  ...(needsProvidersWithoutDataCollection(model) ? { provider: { dataCollection: "deny" } } : {}),
  ...(sessionId ? { sessionId } : {}),
  text: {
    format: {
      type: "json_schema",
      name: "review_response",
      strict: true,
      schema: reviewResponseJsonSchema,
    },
  },
})

/** A completed model call, as the log lines name it. */
type BilledGeneration = {
  /** Finds the call in OpenRouter's activity log. */
  generationId: string
  /** Null when the call reported no usage. */
  reasoningTokens: number | null
}

type SingleAttempt =
  | {
      kind: "accepted"
      review: ReviewResponse
      routedModel: string
      generation: BilledGeneration
      attempt: ModelAttempt
    }
  | {
      kind: "failed"
      attempt: ModelAttempt
      retryable: boolean
      /** An auth or credit status. The key fails for every model, so the ladder stops. */
      keyRejected: boolean
      /** Null when no model call completed. */
      generation: BilledGeneration | null
    }
  | {
      kind: "context_overflow"
      attempt: ModelAttempt
      fittedMaxOutputTokens: number
    }

/** Thrown when the model ladder ends without an accepted review; retains every
 *  attempt, failed ones included. */
export class ReviewRequestError extends Error {
  readonly attempts: ModelAttempt[]
  /** An auth or credit status (401/402/403) stopped the ladder. The key fails
   *  for every model, so `runStages` skips the review stages after this one. */
  readonly keyRejected: boolean
  /** The whole review's time budget ran out, as reported by the
   *  `remainingReviewMs` that createOpenRouterClient takes. */
  readonly deadlineExceeded: boolean

  constructor({
    message,
    attempts,
    keyRejected,
    deadlineExceeded = false,
  }: {
    message: string
    attempts: ModelAttempt[]
    keyRejected: boolean
    deadlineExceeded?: boolean
  }) {
    super(message)
    this.name = "ReviewRequestError"
    this.attempts = attempts
    this.keyRejected = keyRejected
    this.deadlineExceeded = deadlineExceeded
  }
}

/** The generation a failed attempt billed. A context overflow is an HTTP 400,
 *  so its call never completed. */
const getBilledGeneration = (
  attemptResult: Exclude<SingleAttempt, { kind: "accepted" }>,
): BilledGeneration | null => {
  switch (attemptResult.kind) {
    case "failed":
      return attemptResult.generation
    case "context_overflow":
      return null
  }
}

const describeAttempt = (attempt: ModelAttempt): string => {
  const errorSuffix = attempt.errorSummary === null ? "" : ` (${attempt.errorSummary})`
  return `${attempt.model}: ${attempt.outcome}${errorSuffix}`
}

const summarizeAttempts = (attempts: ModelAttempt[]): string => {
  return attempts.map(describeAttempt).join("; ")
}

/** The start of the error the SDK throws when a final response holds no
 *  output items. The SDK keeps this prefix stable for callers to match on
 *  (`validateFinalResponse` in `@openrouter/agent`). */
const EMPTY_OUTPUT_REJECTION_PREFIX = "Invalid final response: empty or invalid output"

/** The usage and duration the SDK reported for a completed model call, or
 *  nulls when no call completed. */
const getReportedCallUsage = (
  completedCall: PostModelCallPayload | undefined,
): Pick<
  ModelAttempt,
  "promptTokens" | "cachedPromptTokens" | "completionTokens" | "costUsd" | "durationMs"
> => ({
  promptTokens: completedCall?.usage?.inputTokens ?? null,
  cachedPromptTokens: completedCall?.usage?.cachedTokens ?? null,
  completionTokens: completedCall?.usage?.outputTokens ?? null,
  costUsd: completedCall?.usage?.cost ?? null,
  durationMs: completedCall?.durationMs ?? null,
})

/** The attempt a rejected SDK call records: an HTTP status, a status-less
 *  network or stream error, a final response the SDK rejected, or a context
 *  overflow a smaller ceiling can fit. */
const attemptFromRejection = ({
  model,
  error,
  rejectedMaxOutputTokens,
  completedCall,
}: {
  model: string
  error: unknown
  rejectedMaxOutputTokens: number
  completedCall: PostModelCallPayload | undefined
}): SingleAttempt => {
  const statusCode = errorStatusCode(error)

  // A call the SDK reported as completed was billed, even when the SDK then
  // rejected its final response
  const reportedUsage = getReportedCallUsage(completedCall)
  const generation: BilledGeneration | null = completedCall
    ? {
        generationId: completedCall.responseId,
        reasoningTokens: completedCall.usage?.reasoningTokens ?? null,
      }
    : null

  // attemptFromResponse records a response with no text as empty_content, so
  // an empty final turn takes the same outcome and retries like any
  // status-less failure
  const isEmptyOutputRejection =
    error instanceof Error && error.message.startsWith(EMPTY_OUTPUT_REJECTION_PREFIX)

  if (isEmptyOutputRejection) {
    return {
      kind: "failed",
      attempt: {
        model,
        outcome: "empty_content",
        ...reportedUsage,
        errorSummary: summarizeError(error),
      },
      retryable: true,
      keyRejected: false,
      generation,
    }
  }

  // A context overflow is still recorded as api_error because the attempt
  // did fail with an HTTP error; the context_overflow kind only steers the retry
  const attempt: ModelAttempt = {
    model,
    outcome: "api_error",
    ...reportedUsage,
    errorSummary: statusCode
      ? `HTTP ${statusCode}: ${summarizeError(error)}`
      : summarizeError(error),
  }
  const fittedCeiling = fittedMaxOutputTokens({ error, rejectedMaxOutputTokens })

  if (fittedCeiling) {
    return { kind: "context_overflow", attempt, fittedMaxOutputTokens: fittedCeiling }
  }

  const keyRejected = statusCode ? KEY_REJECTED_STATUSES.has(statusCode) : false

  // A 4xx other than a 408 or a 429, such as a 400 bad request or a
  // 401/402/403 auth or credit status, is structural and does not retry.
  // Every other failure retries. That includes the status-200 error the SDK
  // throws when a non-streamed body fails its result schema, because a
  // second call can come back well-formed
  const isStructuralClientError = statusCode
    ? statusCode >= 400 && statusCode < 500 && !RETRYABLE_4XX_STATUSES.has(statusCode)
    : false

  return {
    kind: "failed",
    attempt,
    retryable: !isStructuralClientError,
    keyRejected,
    generation,
  }
}

/** The fewest characters in the `analysis` of a real review. The prompt asks for
 *  a line about each changed file, so even one file's line is longer. */
const MIN_ANALYSIS_CHARACTERS = 20

/** A model can spend its whole output on reasoning and then send a well-formed
 *  review that says nothing. Accepted, it would report a clean pass over code
 *  the model gave no account of. */
const isBlankReview = (review: ReviewResponse): boolean => {
  // A non-finding, such as one titled "N/A", is dropped before posting, so a
  // review holding nothing else reports nothing either
  const { findings: realFindings } = filterNonFindings(review.findings)
  return realFindings.length === 0 && review.analysis.trim().length < MIN_ANALYSIS_CHARACTERS
}

/** The models that reason about every review when a provider runs them
 *  properly, by the name a response gives them.
 *  - Leave out a model that may answer without reasoning, because its sound
 *    reviews would fail.
 *  - A response keeps the `:tee` suffix, which OpenRouter lists as a model of
 *    its own. It drops the routing suffixes, such as `:online`. */
const ALWAYS_REASONING_MODELS: ReadonlySet<string> = new Set([
  "z-ai/glm-5.3-flash",
  "z-ai/glm-5.3-flash:tee",
])

/** The highest reasoning token count of an answer that skipped its reasoning.
 *  Such answers report 0 or 1; a review that was reasoned about reports more
 *  than 1,000. */
const MAX_SKIPPED_REASONING_TOKENS = 1

/** Some providers return a well-formed review without running the model's
 *  reasoning. Accepted, it would report a clean pass over code the model
 *  hardly considered. */
const hasSkippedReasoning = (routedModel: string, reasoningTokens: number | null): boolean => {
  if (reasoningTokens === null) return false
  return ALWAYS_REASONING_MODELS.has(routedModel) && reasoningTokens <= MAX_SKIPPED_REASONING_TOKENS
}

/** The attempt a resolved SDK call records: accepted, or failed with the
 *  outcome that names why its answer is not a usable review. */
const attemptFromResponse = ({
  model,
  response,
  text,
  completedCall,
}: {
  model: string
  response: ResponsesResult
  text: string
  completedCall: PostModelCallPayload | undefined
}): SingleAttempt => {
  // Failed-validation attempts still carry usage — they were billed too
  const usage = {
    promptTokens: response.usage?.inputTokens ?? null,
    cachedPromptTokens: response.usage?.inputTokensDetails.cachedTokens ?? null,
    completionTokens: response.usage?.outputTokens ?? null,
    costUsd: response.usage?.cost ?? null,
    durationMs: completedCall?.durationMs ?? null,
  }

  // A Responses result's `id` is its generation id (`gen-…`)
  const generation: BilledGeneration = {
    generationId: response.id,
    reasoningTokens: response.usage?.outputTokensDetails.reasoningTokens ?? null,
  }
  const failedAttempt = ({
    outcome,
    errorSummary,
  }: {
    outcome: AttemptOutcome
    errorSummary: string
  }): SingleAttempt => ({
    kind: "failed",
    attempt: { model, outcome, ...usage, errorSummary },
    retryable: true,
    keyRejected: false,
    generation,
  })
  const failedValidation = (outcome: AttemptOutcome, errorSummary: string): SingleAttempt => {
    // The provider stopped the response early, at the output ceiling or a
    // content filter, so the attempt names that stop rather than the cut-off
    // text it left. An accepted review never reaches here, whatever its status
    if (response.status === "incomplete") {
      const reason = response.incompleteDetails?.reason ?? "unknown reason"
      return failedAttempt({
        outcome: "response_incomplete",
        errorSummary: `response incomplete: ${reason}`,
      })
    }

    return failedAttempt({ outcome, errorSummary })
  }

  // The SDK extracts "" when the output holds no message item, such as a
  // reasoning-only response
  if (text === "") {
    return failedValidation("empty_content", "response had no text content")
  }

  const parsedContent = parseJsonOrNull(text)

  if (parsedContent === null) {
    return failedValidation("invalid_json", "response content is not valid JSON")
  }

  const parsedReview = reviewResponseSchema.safeParse(parsedContent.parsed)

  if (!parsedReview.success) {
    const firstIssue = parsedReview.error.issues[0]
    return failedValidation(
      "schema_mismatch",
      firstIssue
        ? summarizeError(`schema mismatch at ${firstIssue.path.join(".")}: ${firstIssue.message}`)
        : "response JSON does not match the review schema",
    )
  }

  if (isBlankReview(parsedReview.data)) {
    return failedValidation(
      "empty_content",
      "review has no findings and no account of what was checked",
    )
  }

  // This skips failedValidation, which would blame an early stop by the
  // provider. The review is whole, so a stop is not what was wrong with it
  if (hasSkippedReasoning(response.model, generation.reasoningTokens)) {
    return failedAttempt({
      outcome: "no_reasoning",
      errorSummary: `the provider reported a reasoning token count of ${generation.reasoningTokens}`,
    })
  }

  return {
    kind: "accepted",
    review: parsedReview.data,
    routedModel: response.model,
    generation,
    attempt: { model, outcome: "accepted", ...usage, errorSummary: null },
  }
}

/** The client holds no logger. Each requestReview call passes its own, so
 *  concurrent callers can tag their requests' lines with their own props. */
export const createOpenRouterClient = ({
  agent,
  requestTimeoutMs,
  remainingReviewMs,
  retryDelayMs = RETRY_DELAY_MS,
}: {
  agent: AgentLike
  /** Per-attempt deadline. When it elapses the attempt records outcome
   *  `timeout` and the ladder moves on — to the next model when one
   *  exists, otherwise a same-model retry while attempts remain — whether
   *  or not the provider connection closes. The HTTP call is aborted
   *  best-effort. */
  requestTimeoutMs: number
  /** Milliseconds left in the whole review's time budget; 0 or less once
   *  it has run out. Caps every attempt and retry delay. */
  remainingReviewMs: () => number
  retryDelayMs?: number
}): OpenRouterClient => {
  const requestTimeoutSummary = `no response within ${Math.round(requestTimeoutMs / 1000)}s`

  /** How long the next bounded call may run, and the error summary if it
   *  times out. When remainingMs is at or below requestTimeoutMs, the review
   *  deadline ends the call first, so the summary blames it. */
  const getCallTimeout = (remainingMs: number): { timeoutMs: number; timeoutSummary: string } => {
    const reviewDeadlineIsBinding = remainingMs <= requestTimeoutMs

    return {
      timeoutMs: Math.min(requestTimeoutMs, remainingMs),
      timeoutSummary: reviewDeadlineIsBinding ? "review deadline exceeded" : requestTimeoutSummary,
    }
  }

  /** Sends one review request under the per-attempt deadline. Its only log
   *  lines are withDeadline's; requestReview logs each attempt's outcome. */
  const attemptOnce = async (
    reviewRequest: ReviewRequest,
    logger: Logger,
  ): Promise<SingleAttempt> => {
    const { model } = reviewRequest

    // No remaining-time guard here. requestReview calls ensureReviewTimeRemaining
    // before every attempt, so some review time is always left
    const callTimeout = getCallTimeout(remainingReviewMs())

    // The SDK runs the PostModelCall handler during the request, once per
    // completed model call, so the handler appends to this array and the
    // attempt reads the last report once the call settles
    const completedCalls: PostModelCallPayload[] = []
    const hooks: ModelCallHooks = {
      PostModelCall: [
        {
          handler: (report) => {
            completedCalls.push(report)
          },
        },
      ],
    }

    // The Agent SDK starts the request's stream on the first read and takes
    // the Responses result from the stream's completion event.
    // - A stream that closes without a completion event rejects with "Stream
    //   ended without completion event", a status-less error that retries
    //   like a network error.
    // - When every model fails that way, the `@openrouter/sdk` that
    //   `@openrouter/agent` depends on rejected a changed wire field or ignored
    //   a stream error event; only the raw stream tells those apart.
    const sendResult = await withDeadline(
      {
        start: async (signal) => {
          const modelResult = agent.callModel(
            { ...reviewRequest, signal, hooks },
            { retries: { strategy: "none" } },
          )
          const response = await modelResult.getResponse()

          // getText reads the response getResponse already awaited, so it
          // sends no second request
          const text = await modelResult.getText()
          return { response, text }
        },
        timeoutMs: callTimeout.timeoutMs,
      },
      logger.child({ operation: "review request", model }),
    )

    const completedCall = completedCalls.at(-1)

    switch (sendResult.status) {
      // Retryable even when the review deadline caused the timeout, because
      // requestReview checks the deadline before any retry and throws there
      case "timed_out":
        return {
          kind: "failed",
          attempt: {
            model,
            outcome: "timeout",
            ...getReportedCallUsage(undefined),
            errorSummary: callTimeout.timeoutSummary,
          },
          retryable: true,
          keyRejected: false,
          generation: null,
        }
      case "rejected":
        return attemptFromRejection({
          model,
          error: sendResult.error,
          rejectedMaxOutputTokens: reviewRequest.maxOutputTokens,
          completedCall,
        })
      case "resolved":
        return attemptFromResponse({
          model,
          response: sendResult.value.response,
          text: sendResult.value.text,
          completedCall,
        })
    }
  }

  const requestReview: OpenRouterClient["requestReview"] = async (
    { systemPrompt, userPrompt, splitPhase, model, fallbackModel },
    logger,
  ) => {
    const modelLadder = fallbackModel === null ? [model] : [model, fallbackModel]
    const attempts: ModelAttempt[] = []
    const ensureReviewTimeRemaining = (): void => {
      if (remainingReviewMs() > 0) return
      throw new ReviewRequestError({
        message: "review deadline exceeded",
        attempts,
        keyRejected: false,
        deadlineExceeded: true,
      })
    }

    // Each model's attempts end in one of four ways:
    // - An accepted review returns.
    // - A rejected key or a spent review deadline throws, ending the ladder.
    // - A timeout with a next model left, or a structural failure, breaks to
    //   the next model.
    // - A failed last attempt ends the while loop and moves to the next model.
    // When the last model's attempts end without a review, the throw after the
    // loops reports every attempt
    for (const [ladderIndex, ladderModel] of modelLadder.entries()) {
      const nextLadderModel = modelLadder[ladderIndex + 1]

      // `maxOutputTokens`, `modelAttemptNumber` and `sessionId` are reassigned
      // across this model's attempts. Each model starts at the full ceiling
      // because its own endpoints decide what fits, so a context overflow lowers
      // the ceiling only for the same model's retry
      let maxOutputTokens = MAX_OUTPUT_TOKENS
      let modelAttemptNumber = 1

      // In a split review, each model starts in the session the phases share.
      // OpenRouter tracks a session per model, so that session does not tie the
      // fallback model to the provider that failed the primary one
      let sessionId = splitPhase?.sessionId

      while (modelAttemptNumber <= MAX_ATTEMPTS_PER_MODEL) {
        ensureReviewTimeRemaining()
        const attemptResult = await attemptOnce(
          buildReviewRequest({
            systemPrompt,
            userPrompt,
            passMessage: splitPhase?.passMessage,
            model: ladderModel,
            maxOutputTokens,
            sessionId,
          }),
          logger,
        )

        if (attemptResult.kind === "accepted") {
          attempts.push(attemptResult.attempt)
          logger.info("review response accepted", {
            model: ladderModel,
            routedModel: attemptResult.routedModel,
            ...attemptResult.generation,
            totalAttemptCount: attempts.length,
          })
          return {
            review: attemptResult.review,
            modelUsed: attemptResult.routedModel,
            attempts,
          }
        }

        attempts.push(attemptResult.attempt)

        logger.warn("review attempt failed", {
          model: ladderModel,
          modelAttemptNumber,
          outcome: attemptResult.attempt.outcome,
          errorSummary: attemptResult.attempt.errorSummary,
          ...getBilledGeneration(attemptResult),
        })

        if (attemptResult.kind === "failed" && attemptResult.keyRejected) {
          throw new ReviewRequestError({
            message: `OpenRouter auth/credit error — aborting without fallback: ${summarizeAttempts(attempts)}`,
            attempts,
            keyRejected: true,
          })
        }

        // Checked again after the failure so a spent deadline ends the ladder
        // with the deadline error, never the generic ladder-exhausted error below
        ensureReviewTimeRemaining()

        // A timeout consumed a full deadline window and signals live provider
        // degradation. Retrying the same model would double the wait before
        // the fallback runs — past a typical workflow job timeout — so the
        // break skips the retry and its delay and the outer loop moves to the
        // next model. A last-rung timeout still retries because no other
        // model remains.
        if (attemptResult.attempt.outcome === "timeout" && nextLadderModel) {
          logger.info("advancing to fallback model without same-model retry", {
            from: ladderModel,
            to: nextLadderModel,
          })
          break
        }

        // A structural failure ends this model's attempts. A context overflow
        // is not a `failed` result, so it goes on to the fitted-ceiling retry
        if (attemptResult.kind === "failed" && !attemptResult.retryable) break

        modelAttemptNumber++
        const retryRemains = modelAttemptNumber <= MAX_ATTEMPTS_PER_MODEL

        // An overflow on the model's last attempt has no retry left to use the
        // fitted ceiling, so the loop ends and any next model starts at the
        // full ceiling
        if (retryRemains && attemptResult.kind === "context_overflow") {
          maxOutputTokens = attemptResult.fittedMaxOutputTokens
          logger.info("retrying with an output ceiling that fits the endpoint's context window", {
            model: ladderModel,
            maxOutputTokens,
          })
        }

        // OpenRouter sends the same session, or a repeated prompt without a
        // session id, back to the provider that answered it.
        // - The retry of a failed attempt starts a new session, so its provider
        //   is chosen afresh.
        // - The retry after a context overflow starts no new session. Its lower
        //   output ceiling fits the endpoint that refused the request, and a
        //   split review keeps the session its other calls use.
        if (attemptResult.kind === "failed") {
          sessionId = randomUUID()
        }

        // The delay shrinks to the time left so it never outlasts the review
        // deadline; ensureReviewTimeRemaining above confirmed some time is left
        if (retryRemains && retryDelayMs > 0) {
          await new Promise((resolve) => {
            setTimeout(resolve, Math.ceil(Math.min(retryDelayMs, remainingReviewMs())))
          })
        }
      }
    }

    throw new ReviewRequestError({
      message: `review request failed after ${attempts.length} attempt(s): ${summarizeAttempts(attempts)}`,
      attempts,
      keyRejected: false,
    })
  }

  return { requestReview }
}
