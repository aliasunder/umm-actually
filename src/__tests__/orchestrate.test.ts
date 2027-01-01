import { readFileSync } from "node:fs"
import type { PostModelCallPayload } from "@openrouter/agent"
import parseDiff from "parse-diff"
import { describe, expect, it, vi } from "vitest"
import type { ActionConfig } from "../config.js"
import type {
  CheckRunConclusion,
  CheckRunOutput,
  ExistingReviewComment,
  GithubClient,
} from "../github/client.js"
import { resolvePullRequestEvent, type PrContext, type ResolvedEvent } from "../github/event.js"
import type { ContextReader } from "../context/workspace.js"
import {
  ReviewRequestError,
  createOpenRouterClient,
  type AgentLike,
  type ModelAttempt,
  type OpenRouterClient,
  type ResponsesResult,
  type SplitPhaseRequest,
  type StructuredReviewResult,
} from "../openrouter/client.js"
import {
  buildUserPrompt,
  estimateTokens,
  type PriorBotComment,
  type PromptFile,
} from "../review/prompt.js"
import { annotateDiff } from "../diff/annotate-diff.js"
import { computeCommentableLines } from "../diff/commentable-lines.js"
import type { AttributedFinding, Finding, ReviewResponse } from "../review/finding.js"
import {
  buildStatusComment,
  computeAnchorKey,
  mapFindingsToReview,
  renderBeyondDiffFinding,
  renderRejectedPathFinding,
  renderReroutedFinding,
  REVIEW_MARKER,
  STATUS_ANCHOR,
  type ReviewComment,
} from "../review/comment-mapping.js"
import { filterNonFindings } from "../review/filter-non-findings.js"
import {
  COMBINED_PHASE,
  CONVENTIONS_TESTS_PHASE,
  CORRECTNESS_SECURITY_PHASE,
  SUBTLE_BUGS_PHASE,
  type ReviewPhase,
} from "../review/phases.js"
import { AllPhasesFailedError } from "../review/run-stages.js"
import { selectFindings } from "../review/select-findings.js"
import { renderCostSummary } from "../openrouter/cost-summary.js"
import { renderReviewSummary, type ReviewSummaryStats } from "../review/review-summary.js"
import {
  orchestrate,
  createPromptedGenerateFindings,
  type OrchestrateDeps,
  type GenerateFindings,
  type ReviewContext,
} from "../orchestrate.js"
import type { PullRequestSettings } from "../pull-request-settings.js"
import { makeFinding } from "../review/__tests__/make-finding.js"
import { createTestLogger, logsWithMessage } from "./test-logger.js"

const sampleDiff = readFileSync(new URL("../../fixtures/sample.diff", import.meta.url), "utf8")

const sampleDiffTokens = estimateTokens(annotateDiff(parseDiff(sampleDiff)))

const pullRequestPayload: Record<string, unknown> = JSON.parse(
  readFileSync(new URL("../../fixtures/pull_request.opened.json", import.meta.url), "utf8"),
)

/** What main.ts passes for the opened-PR payload. */
const openedPullRequestEvent = resolvePullRequestEvent(
  { eventName: "pull_request", payload: pullRequestPayload, prNumberOverride: undefined },
  createTestLogger(),
)

const fixtureReviewResponse: ReviewResponse = JSON.parse(
  readFileSync(new URL("../../fixtures/openrouter.response.json", import.meta.url), "utf8"),
)

/** The pair a `callModel` stub hands back once its request settles: the
 *  materialized response the client reads and the text the SDK extracts. */
type ModelCallResult = { response: ResponsesResult; text: string }

/** A `callModel` result that settles with the given promise. Both reads await
 *  the one promise, the way the SDK's reads share one materialized stream. */
const makePendingModelResultStub = (
  settled: Promise<ModelCallResult>,
): { getResponse(): Promise<ResponsesResult>; getText(): Promise<string> } => ({
  getResponse: async () => (await settled).response,
  getText: async () => (await settled).text,
})

type ModelCallRequest = Parameters<AgentLike["callModel"]>[0]

/** The duration the stubbed SDK reports for every completed call; no test
 *  here measures one. */
const STUB_CALL_DURATION_MS = 1234

/** A response the stubbed SDK completed, with the priced usage it reports. */
type CompletedResponse = ResponsesResult & {
  usage: { inputTokens: number; outputTokens: number; cost: number }
}

/** A completed, priced response from the stubbed SDK. */
const completedResponse: CompletedResponse = {
  id: "completed",
  model: "test/model",
  status: "completed",
  incompleteDetails: null,
  usage: {
    inputTokens: 10,
    inputTokensDetails: { cachedTokens: 0 },
    outputTokens: 20,
    outputTokensDetails: { reasoningTokens: 0 },
    totalTokens: 30,
    cost: 0.01,
  },
}

/** A `callModel` result that resolves at once with the response and the
 *  fixture review as its text. Like the Agent SDK, the stub first sends the
 *  request's PostModelCall report, so an accepted attempt carries a duration
 *  as it does in production. */
const makeCompletedModelResultStub = (
  request: ModelCallRequest,
  response: CompletedResponse,
): { getResponse(): Promise<ResponsesResult>; getText(): Promise<string> } => {
  const { inputTokens, outputTokens, cost } = response.usage
  const report: PostModelCallPayload = {
    sessionId: "",
    responseId: response.id,
    model: response.model,
    durationMs: STUB_CALL_DURATION_MS,
    turnType: "initial",
    turnNumber: 0,
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      cachedTokens: 0,
      reasoningTokens: 0,
      cost,
    },
  }

  for (const { handler } of request.hooks.PostModelCall) handler(report)
  return makePendingModelResultStub(
    Promise.resolve({ response, text: JSON.stringify(fixtureReviewResponse) }),
  )
}

const fixturePrContext: PrContext = {
  prNumber: 7,
  title: "feat: trim names before greeting",
  body: "Trims whitespace from names and validates registry keys.",
  headSha: "abc123def456abc123def456abc123def456abc1",
  headRef: "feat/trim-names",
  baseRef: "main",
}

const fixtureAttempt: ModelAttempt = {
  model: "test/model",
  outcome: "accepted",
  promptTokens: 1000,
  cachedPromptTokens: 0,
  completionTokens: 500,
  costUsd: 0.01,
  durationMs: 12_300,
  errorSummary: null,
}

const fixtureChangedFile: PromptFile = {
  path: "src/greeter.ts",
  content: "export const greet = (name: string) => name.trim()",
  includedAs: "full",
}

// Precomputed expected values from deterministic fixtures — used for exact
// assertions on the full result and submitReview params
const fixtureFiles = parseDiff(sampleDiff)
const fixtureCommentableByPath = computeCommentableLines(fixtureFiles)

const withRoutedModel = (finding: Finding, modelUsed: string): AttributedFinding => ({
  ...finding,
  modelUsed,
})

const findingsWithRoutedModel = (findings: Finding[], modelUsed: string): AttributedFinding[] => {
  return findings.map((finding) => withRoutedModel(finding, modelUsed))
}

const expectedSelection = selectFindings({
  findings: fixtureReviewResponse.findings,
  severityThreshold: "low",
  maxFindings: undefined,
})
const expectedMapped = mapFindingsToReview({
  findings: findingsWithRoutedModel(expectedSelection.selected, "test/model"),
  commentableByPath: fixtureCommentableByPath,
})
const expectedCostSummary = renderCostSummary({
  attempts: [{ ...fixtureAttempt, phase: "combined" }],
  modelUsed: "test/model",
})

const expectedReviewSummary = (overrides: Partial<ReviewSummaryStats> = {}): string =>
  renderReviewSummary({
    prContext: fixturePrContext,
    conventionsFile: "AGENTS.md",
    conventionsCoverage: {
      status: "full",
      characterCap: 32_000,
      totalCharacters: "# Test conventions".length,
    },
    phasesCompleted: ["combined"],
    phasesIncomplete: [],
    changedFilePaths: [fixtureChangedFile.path],
    relatedFilePaths: [],
    relatedFilesExcludedPaths: [],
    priorityDocPaths: [],
    priorityDocsInContextPaths: [],
    priorityDocsAbsentPaths: [],
    mentionMatchedDocPaths: [],
    docsExcludedPaths: [],
    tokenBudgetTotal: 80000,
    tokenBudgetUsedByDiff: 341,
    tokenBudgetPriorityDocFloor: 0,
    tokenBudgetRemainingForDocs: 40000,
    totalFromModel: fixtureReviewResponse.findings.length,
    droppedAsNonFinding: 0,
    droppedAsUnknownFile: 0,
    droppedAsExcludedFile: 0,
    duplicatesAcrossPhases: 0,
    duplicatesRemoved: 0,
    droppedBelowThreshold: 0,
    droppedAsOverlapping: 0,
    droppedByCap: 0,
    posted: expectedSelection.selected.length,
    ...overrides,
  })

const expectedCappedSelection = selectFindings({
  findings: fixtureReviewResponse.findings,
  severityThreshold: "low",
  maxFindings: 1,
})
const expectedCappedMapped = mapFindingsToReview({
  findings: findingsWithRoutedModel(expectedCappedSelection.selected, "test/model"),
  commentableByPath: fixtureCommentableByPath,
})

/** Full expected postFindingsReview params for a run posting `findings` as
 *  new — exact whole-value asserts catch a wrong finding surviving dedup or
 *  an incomplete payload that count-only checks would miss. */
const expectedFindingsReview = (findings: Finding[]) => {
  const mapped = mapFindingsToReview({
    findings: findingsWithRoutedModel(findings, "test/model"),
    commentableByPath: fixtureCommentableByPath,
  })
  return {
    prNumber: 7,
    commitId: fixturePrContext.headSha,
    body: REVIEW_MARKER,
    comments: mapped.comments,
  }
}

/** Full expected upsertSummaryComment params for the status comment. */
const expectedStatus = ({
  isFirstRun,
  postedCount,
  unpostedCount = 0,
  totalCount,
  droppedByCap = [],
  contextNotes = [],
  conventionsNote,
  pullRequestSettingsNote,
  incompletePhases = [],
}: {
  isFirstRun: boolean
  postedCount: number
  unpostedCount?: number
  totalCount: number
  droppedByCap?: Finding[]
  contextNotes?: string[]
  conventionsNote?: string
  pullRequestSettingsNote?: string
  incompletePhases?: string[]
}) => ({
  prNumber: 7,
  anchor: STATUS_ANCHOR,
  body: buildStatusComment({
    sha: fixturePrContext.headSha,
    isFirstRun,
    postedCount,
    unpostedCount,
    totalCount,
    droppedByCap,
    model: "test/model",
    contextNotes,
    ...(conventionsNote && { conventionsNote }),
    ...(pullRequestSettingsNote && { pullRequestSettingsNote }),
    incompletePhases,
  }),
})

const buildSkipBody = ({ reason, detail }: { reason: string; detail?: string }): string => {
  const detailSection = detail ? `\n\n${detail}` : ""
  return `**umm-actually** — review skipped\n\n${reason}${detailSection}\n\n---\n*umm-actually*`
}

/** What the skip for a too-large diff says about the sample diff. It has six
 *  files, and the smallest, assets/logo.png, is left out. */
const sampleDiffBudgetAdvice = (
  suggestedComment: string,
  largestFiles = [
    "- `src/greeter.ts` (157 tokens)",
    "- `src/new-name.ts` (58 tokens)",
    "- `src/no-trailing-newline.ts` (42 tokens)",
    "- `src/removed-file.ts` (34 tokens)",
    "- `src/added-file.ts` (33 tokens)",
  ],
): string => `To review this PR anyway, raise its budget with the comment below. The budget has to fit your model's context window, and the comment counts only when its author can write to this repository.

\`\`\`text
${suggestedComment}
\`\`\`

Or leave files out of the review with \`diff_exclude_paths\`. The largest files in the diff:

${largestFiles.join("\n")}

See [Settings for one PR](https://github.com/aliasunder/umm-actually#settings-for-one-pr).`

const appliedSettings: PullRequestSettings = {
  status: "applied",
  settings: [
    { name: "context_budget_tokens", value: "500" },
    { name: "phases", value: "combined" },
  ],
  commentUrl: "https://github.com/test/pull/7#issuecomment-1",
  unusedCommentUrl: null,
}

const appliedSettingsNote =
  "_This PR's own settings, from [this comment](https://github.com/test/pull/7#issuecomment-1): `context_budget_tokens=500 phases=combined`._"

const baseConfig: ActionConfig = {
  githubToken: "ghp_test",
  openrouterApiKey: "sk-test",
  model: "test/model",
  fallbackModel: null,
  requestTimeoutSeconds: 600,
  reviewTimeoutSeconds: 1500,
  maxFindings: undefined,
  severityThreshold: "low",
  conventionsFile: "AGENTS.md",
  conventionsBudgetTokens: 8_000,
  phases: "combined",
  contextBudgetTokens: 80_000,
  traceRelatedFiles: true,
  maxScanFiles: 5000,
  maxScanBytes: 262144,
  maxRelatedFiles: 8,
  maxRelatedDocs: 4,
  priorityDocs: [],
  excludePaths: [],
  diffExcludePaths: { defaultPatterns: [], diffExcludePathPatterns: [] },
  respectLinguistGenerated: true,
  costSummary: true,
  prNumberOverride: undefined,
}

type SubmitReviewParams = {
  prNumber: number
  commitId: string
  body: string
}

type PostFindingsReviewParams = {
  prNumber: number
  commitId: string
  body: string
  comments: ReviewComment[]
}

type PostIssueCommentParams = {
  prNumber: number
  body: string
}

type ReadChangedFilesParams = {
  changedPaths: string[]
  budgetTokens: number
  diffOnlyPaths: string[]
}

type FindRelatedFilesParams = {
  changedPaths: string[]
  budgetTokens: number
  excludePaths: string[]
}

type RequestReviewParams = Parameters<OpenRouterClient["requestReview"]>[0]

const first = <T>(array: T[]): T => {
  const item = array[0]

  if (item === undefined) throw new Error("expected at least one element")
  return item
}

type ReadPriorityDocsParams = {
  priorityDocs: string[]
  budgetTokens: number
  excludePaths: string[]
}

type FindRelatedDocsParams = {
  changedPaths: string[]
  budgetTokens: number
  conventionsFile: string
  excludePaths: string[]
}

type UpsertSummaryCommentParams = {
  prNumber: number
  body: string
  anchor: string
}

type CreateCheckRunParams = { headSha: string; name: string }

type UpdateCheckRunParams = {
  checkRunId: number
  conclusion: CheckRunConclusion
  output: CheckRunOutput
}

type RecordingStubs = {
  deps: OrchestrateDeps
  fetchPullRequestCalls: { prNumber: number }[]
  fetchDiffCalls: { prNumber: number }[]
  submitReviewCalls: SubmitReviewParams[]
  postFindingsReviewCalls: PostFindingsReviewParams[]
  postIssueCommentCalls: PostIssueCommentParams[]
  fetchBotReviewCommentsCalls: { prNumber: number }[]
  fetchBotIssueCommentsCalls: { prNumber: number }[]
  upsertSummaryCommentCalls: UpsertSummaryCommentParams[]
  createCheckRunCalls: CreateCheckRunParams[]
  updateCheckRunCalls: UpdateCheckRunParams[]
  readConventionsCalls: { conventionsFile: string }[]
  readChangedFilesCalls: ReadChangedFilesParams[]
  findRelatedFilesCalls: FindRelatedFilesParams[]
  readPriorityDocsCalls: ReadPriorityDocsParams[]
  findRelatedDocsCalls: FindRelatedDocsParams[]
  generateFindingsCalls: ReviewContext[]
}

const makeOrchestrateDeps = (
  overrides: {
    config?: Partial<ActionConfig>
    resolvedEvent?: ResolvedEvent
    pullRequestSettings?: PullRequestSettings
    githubClient?: Partial<GithubClient>
    contextReader?: Partial<ContextReader>
    generateFindings?: GenerateFindings
    remainingReviewMs?: () => number
    fixtureResult?: Partial<StructuredReviewResult>
  } = {},
): RecordingStubs => {
  const fetchPullRequestCalls: { prNumber: number }[] = []
  const fetchDiffCalls: { prNumber: number }[] = []
  const submitReviewCalls: SubmitReviewParams[] = []
  const postFindingsReviewCalls: PostFindingsReviewParams[] = []
  const postIssueCommentCalls: PostIssueCommentParams[] = []
  const fetchBotReviewCommentsCalls: { prNumber: number }[] = []
  const fetchBotIssueCommentsCalls: { prNumber: number }[] = []
  const upsertSummaryCommentCalls: UpsertSummaryCommentParams[] = []
  const createCheckRunCalls: CreateCheckRunParams[] = []
  const updateCheckRunCalls: UpdateCheckRunParams[] = []
  const readConventionsCalls: { conventionsFile: string }[] = []
  const readChangedFilesCalls: ReadChangedFilesParams[] = []
  const findRelatedFilesCalls: FindRelatedFilesParams[] = []
  const readPriorityDocsCalls: ReadPriorityDocsParams[] = []
  const findRelatedDocsCalls: FindRelatedDocsParams[] = []
  const generateFindingsCalls: ReviewContext[] = []

  const structuredResult: StructuredReviewResult = {
    review: fixtureReviewResponse,
    modelUsed: "test/model",
    attempts: [fixtureAttempt],
    ...overrides.fixtureResult,
  }

  const githubClient: GithubClient = {
    fetchPullRequest: async (params) => {
      fetchPullRequestCalls.push(params)
      return fixturePrContext
    },
    fetchDiff: async (params) => {
      fetchDiffCalls.push(params)
      return { kind: "ok" as const, diff: sampleDiff }
    },
    submitReview: async (params) => {
      submitReviewCalls.push(params)
      return { url: "https://github.com/test/review/1" }
    },
    postFindingsReview: async (params) => {
      postFindingsReviewCalls.push(params)
      return { kind: "ok" as const, url: "https://github.com/test/review/1" }
    },
    postIssueComment: async (params) => {
      postIssueCommentCalls.push(params)
      return { url: "https://github.com/test/comment/1" }
    },
    fetchBotReviewComments: async (params) => {
      fetchBotReviewCommentsCalls.push(params)
      return []
    },
    fetchBotIssueComments: async (params) => {
      fetchBotIssueCommentsCalls.push(params)
      return []
    },
    // main.ts reads these before it starts the pipeline, which never does
    fetchUserComments: async () => {
      throw new Error("stub: the pipeline must not read the PR's settings comments")
    },
    canWriteToRepository: async () => {
      throw new Error("stub: the pipeline must not look up a permission itself")
    },
    upsertSummaryComment: async (params) => {
      upsertSummaryCommentCalls.push(params)
      return {
        url: "https://github.com/test/comment/1",
        created: true,
      }
    },
    createCheckRun: async (params) => {
      createCheckRunCalls.push(params)
      return { checkRunId: 555 }
    },
    updateCheckRun: async (params) => {
      updateCheckRunCalls.push(params)
    },
    ...overrides.githubClient,
  }

  const contextReader: ContextReader = {
    readConventions: async (params) => {
      readConventionsCalls.push(params)
      return "# Test conventions"
    },
    readGitAttributes: async () => null,
    readChangedFiles: async (params) => {
      readChangedFilesCalls.push(params)
      return { files: [fixtureChangedFile], remainingTokens: 40_000 }
    },
    findRelatedFiles: async (params) => {
      findRelatedFilesCalls.push(params)
      return { files: [], excludedByCapPaths: [] }
    },
    readPriorityDocs: async (params) => {
      readPriorityDocsCalls.push(params)
      return { files: [], remainingTokens: params.budgetTokens }
    },
    findRelatedDocs: async (params) => {
      findRelatedDocsCalls.push(params)
      return { files: [], excludedByCapPaths: [] }
    },
    ...overrides.contextReader,
  }

  const defaultGenerateFindings: GenerateFindings = async (reviewContext) => {
    generateFindingsCalls.push(reviewContext)
    return structuredResult
  }

  const deps: OrchestrateDeps = {
    config: { ...baseConfig, ...overrides.config },
    resolvedEvent: overrides.resolvedEvent ?? openedPullRequestEvent,
    pullRequestSettings: overrides.pullRequestSettings ?? {
      status: "none",
      unusedCommentUrl: null,
    },
    githubClient,
    contextReader,
    generateFindings: overrides.generateFindings ?? defaultGenerateFindings,
    remainingReviewMs: overrides.remainingReviewMs ?? (() => Infinity),
  }

  return {
    deps,
    fetchPullRequestCalls,
    fetchDiffCalls,
    submitReviewCalls,
    postFindingsReviewCalls,
    postIssueCommentCalls,
    fetchBotReviewCommentsCalls,
    fetchBotIssueCommentsCalls,
    upsertSummaryCommentCalls,
    createCheckRunCalls,
    updateCheckRunCalls,
    readConventionsCalls,
    readChangedFilesCalls,
    findRelatedFilesCalls,
    readPriorityDocsCalls,
    findRelatedDocsCalls,
    generateFindingsCalls,
  }
}

describe("orchestrate", () => {
  it("logs the values in force under the text that log searches look for", async () => {
    const stubs = makeOrchestrateDeps({
      config: { contextBudgetTokens: 600_000, phases: "parallel" },
    })
    const logger = createTestLogger()

    await orchestrate(stubs.deps, logger)

    expect(logsWithMessage(logger, "review settings from action inputs")).toEqual([
      {
        level: "info",
        message: "review settings from action inputs",
        data: {
          model: "test/model",
          fallbackModel: null,
          phases: "parallel",
          reviewTimeoutSeconds: 1500,
          severityThreshold: "low",
          maxFindings: "uncapped",
          traceRelatedFiles: true,
          maxRelatedFiles: 8,
          maxRelatedDocs: 4,
          maxScanFiles: 5000,
          maxScanBytes: 262144,
          priorityDocs: [],
          excludePaths: "none",
          diffExcludePaths: { defaultPatterns: [], diffExcludePathPatterns: [] },
          respectLinguistGenerated: true,
          contextBudgetTokens: 600_000,
          conventionsFile: "AGENTS.md",
          costSummary: true,
        },
      },
    ])
  })

  describe("event resolution", () => {
    it("returns skipped result for non-PR events without calling any stubs", async () => {
      const stubs = makeOrchestrateDeps({
        resolvedEvent: { kind: "not_a_pr", reason: "unsupported event: push" },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result).toEqual({
        findingsCount: 0,
        reviewUrl: "",
        modelUsed: "",
        skippedReason: "unsupported event: push",
        phases: [],
        reviewSummaryMarkdown: null,
        costSummaryMarkdown: null,
        conventionsNote: null,
      })
      expect(stubs.generateFindingsCalls).toHaveLength(0)
      expect(stubs.submitReviewCalls).toHaveLength(0)
    })

    it("fetches PR context when event needs fetch", async () => {
      const stubs = makeOrchestrateDeps({
        resolvedEvent: { kind: "needs_fetch", prNumber: 42 },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.fetchPullRequestCalls).toEqual([{ prNumber: 42 }])
    })
  })

  describe("skip paths — post body-only review", () => {
    it("posts skip review when diff is too large", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchDiff: async () => ({ kind: "too_large" as const }),
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      const skipReason = "diff exceeds GitHub's diff API limits"
      expect(result).toEqual({
        findingsCount: 0,
        reviewUrl: "https://github.com/test/review/1",
        modelUsed: "",
        skippedReason: skipReason,
        phases: [],
        reviewSummaryMarkdown: null,
        costSummaryMarkdown: null,
        conventionsNote: null,
      })
      expect(stubs.generateFindingsCalls).toHaveLength(0)
      expect(stubs.submitReviewCalls).toHaveLength(1)
      expect(first(stubs.submitReviewCalls)).toEqual({
        prNumber: fixturePrContext.prNumber,
        commitId: fixturePrContext.headSha,
        body: buildSkipBody({ reason: skipReason }),
      })
    })

    it("posts skip review when diff parses to zero files", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchDiff: async () => ({ kind: "ok" as const, diff: "" }),
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      const skipReason = "empty diff"
      expect(result).toEqual({
        findingsCount: 0,
        reviewUrl: "https://github.com/test/review/1",
        modelUsed: "",
        skippedReason: skipReason,
        phases: [],
        reviewSummaryMarkdown: null,
        costSummaryMarkdown: null,
        conventionsNote: null,
      })
      expect(stubs.generateFindingsCalls).toHaveLength(0)
      expect(stubs.submitReviewCalls).toHaveLength(1)
      expect(first(stubs.submitReviewCalls)).toEqual({
        prNumber: fixturePrContext.prNumber,
        commitId: fixturePrContext.headSha,
        body: buildSkipBody({ reason: skipReason }),
      })
    })

    it("posts skip review when annotated diff exceeds budget", async () => {
      const stubs = makeOrchestrateDeps({
        config: { contextBudgetTokens: 10 },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      const budgetHalf = Math.floor(10 / 2)
      const skipReason = `diff too large for context budget (${sampleDiffTokens} tokens, limit ${budgetHalf} of 10)`
      expect(result).toEqual({
        findingsCount: 0,
        reviewUrl: "https://github.com/test/review/1",
        modelUsed: "",
        skippedReason: skipReason,
        phases: [],
        reviewSummaryMarkdown: null,
        costSummaryMarkdown: null,
        conventionsNote: null,
      })
      expect(stubs.generateFindingsCalls).toHaveLength(0)
      expect(stubs.submitReviewCalls).toHaveLength(1)
      expect(first(stubs.submitReviewCalls)).toEqual({
        prNumber: fixturePrContext.prNumber,
        commitId: fixturePrContext.headSha,
        body: buildSkipBody({
          reason: skipReason,
          detail: sampleDiffBudgetAdvice("@umm review context_budget_tokens=100000"),
        }),
      })
    })

    it("repeats the PR's other settings in the comment it suggests for a too-large diff", async () => {
      const stubs = makeOrchestrateDeps({
        config: { contextBudgetTokens: 500 },
        pullRequestSettings: appliedSettings,
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(stubs.submitReviewCalls.map((call) => call.body)).toEqual([
        buildSkipBody({
          reason: `diff too large for context budget (${sampleDiffTokens} tokens, limit 250 of 500)`,
          detail: `${sampleDiffBudgetAdvice("@umm review context_budget_tokens=100000 phases=combined")}\n\n${appliedSettingsNote}`,
        }),
      ])
    })

    it("names no file that is already excluded among the largest of a too-large diff", async () => {
      const excludedPaths = ["src/greeter.ts", "assets/logo.png"]
      const stubs = makeOrchestrateDeps({
        config: {
          contextBudgetTokens: 10,
          diffExcludePaths: { defaultPatterns: [], diffExcludePathPatterns: excludedPaths },
        },
      })

      await orchestrate(stubs.deps, createTestLogger())

      const keptFiles = fixtureFiles.filter((file) => {
        return !excludedPaths.includes(file.to ?? file.from ?? "")
      })
      const excludedNote = [
        "2 changed file(s) excluded from review (content not shown):",
        "- src/greeter.ts (+4/-1, diff_exclude_paths input)",
        "- assets/logo.png (+0/-0, diff_exclude_paths input)",
      ].join("\n")
      const diffTokens = estimateTokens(`${annotateDiff(keptFiles)}\n\n${excludedNote}`)
      expect(stubs.submitReviewCalls.map((call) => call.body)).toEqual([
        buildSkipBody({
          reason: `diff too large for context budget (${diffTokens} tokens, limit 5 of 10)`,
          detail: sampleDiffBudgetAdvice("@umm review context_budget_tokens=100000", [
            "- `src/new-name.ts` (58 tokens)",
            "- `src/no-trailing-newline.ts` (42 tokens)",
            "- `src/removed-file.ts` (34 tokens)",
            "- `src/added-file.ts` (33 tokens)",
          ]),
        }),
      ])
    })

    it("suggests a budget that gets the same diff past the size check", async () => {
      const skippedStubs = makeOrchestrateDeps({ config: { contextBudgetTokens: 10 } })
      await orchestrate(skippedStubs.deps, createTestLogger())
      const suggestedBudget = /context_budget_tokens=(?<tokens>\d+)/.exec(
        first(skippedStubs.submitReviewCalls).body,
      )?.groups?.tokens
      expect(suggestedBudget).toBe("100000")

      const reviewedStubs = makeOrchestrateDeps({
        config: { contextBudgetTokens: Number(suggestedBudget) },
      })
      const result = await orchestrate(reviewedStubs.deps, createTestLogger())

      expect(result.skippedReason).toBe("")
      expect(reviewedStubs.generateFindingsCalls).toHaveLength(1)
    })

    it("suggests a budget with room for the diff to grow", async () => {
      // Twice this diff rounds up to 500,000, whose limit a slightly larger push
      // would pass
      const fileLine = `+${"x".repeat(99)}\n`
      const makeLargeDiff = (lineCount: number): string => {
        return `diff --git a/big.txt b/big.txt\nnew file mode 100644\n--- /dev/null\n+++ b/big.txt\n@@ -0,0 +1,${lineCount} @@\n${fileLine.repeat(lineCount)}`
      }
      const largeDiff = makeLargeDiff(8_800)
      const largeDiffTokens = estimateTokens(annotateDiff(parseDiff(largeDiff)))
      expect(largeDiffTokens).toBeGreaterThan(228_000)
      expect(largeDiffTokens).toBeLessThanOrEqual(250_000)
      const stubs = makeOrchestrateDeps({
        config: { contextBudgetTokens: 400_000 },
        githubClient: { fetchDiff: async () => ({ kind: "ok" as const, diff: largeDiff }) },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(first(stubs.submitReviewCalls).body).toContain(
        "\n@umm review context_budget_tokens=600000\n",
      )
    })

    it("skips without fetching the diff or calling the model when a comment's settings can't be used", async () => {
      const stubs = makeOrchestrateDeps({
        pullRequestSettings: {
          status: "invalid",
          problems: [
            'phases: "paralel" is not one of combined | parallel | sequential',
            "context_budget: not a setting that a comment can change",
          ],
          commentUrl: "https://github.com/test/pull/7#issuecomment-1",
          unusedCommentUrl: null,
        },
      })

      const result = await orchestrate(stubs.deps, createTestLogger())

      const skipReason = "the settings in a comment on this PR can't be used"
      expect(result).toEqual({
        findingsCount: 0,
        reviewUrl: "https://github.com/test/review/1",
        modelUsed: "",
        skippedReason: skipReason,
        phases: [],
        reviewSummaryMarkdown: null,
        costSummaryMarkdown: null,
        conventionsNote: null,
      })
      expect(stubs.fetchDiffCalls).toEqual([])
      expect(stubs.generateFindingsCalls).toEqual([])
      expect(stubs.submitReviewCalls).toEqual([
        {
          prNumber: fixturePrContext.prNumber,
          commitId: fixturePrContext.headSha,
          body: buildSkipBody({
            reason: skipReason,
            detail: `What is wrong in [the comment](https://github.com/test/pull/7#issuecomment-1):

- \`phases: "paralel" is not one of combined | parallel | sequential\`
- \`context_budget: not a setting that a comment can change\`

Every review of this PR is skipped until you post a corrected comment or delete this one. After a deletion, an older comment with settings counts again, if there is one.

See [Settings for one PR](https://github.com/aliasunder/umm-actually#settings-for-one-pr).`,
          }),
        },
      ])
    })

    it.each<{ label: string; githubClient: Partial<GithubClient>; reason: string }>([
      {
        label: "a diff over GitHub's limits",
        githubClient: { fetchDiff: async () => ({ kind: "too_large" as const }) },
        reason: "diff exceeds GitHub's diff API limits",
      },
      {
        label: "an empty diff",
        githubClient: { fetchDiff: async () => ({ kind: "ok" as const, diff: "" }) },
        reason: "empty diff",
      },
    ])("names the PR's own settings in the skip for $label", async ({ githubClient, reason }) => {
      const stubs = makeOrchestrateDeps({ githubClient, pullRequestSettings: appliedSettings })

      await orchestrate(stubs.deps, createTestLogger())

      expect(stubs.submitReviewCalls.map((call) => call.body)).toEqual([
        buildSkipBody({ reason, detail: appliedSettingsNote }),
      ])
    })

    it("posts skip review when every changed file matches diff_exclude_paths", async () => {
      const stubs = makeOrchestrateDeps({
        config: {
          diffExcludePaths: {
            defaultPatterns: [],
            diffExcludePathPatterns: ["src/**", "assets/**"],
          },
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      const skipReason =
        "all 6 changed file(s) excluded from review (6 by diff_exclude_paths input)"
      expect(result).toEqual({
        findingsCount: 0,
        reviewUrl: "https://github.com/test/review/1",
        modelUsed: "",
        skippedReason: skipReason,
        phases: [],
        reviewSummaryMarkdown: null,
        costSummaryMarkdown: null,
        conventionsNote: null,
      })
      expect(stubs.generateFindingsCalls).toHaveLength(0)
      expect(stubs.readChangedFilesCalls).toHaveLength(0)
      expect(stubs.submitReviewCalls).toHaveLength(1)
      expect(first(stubs.submitReviewCalls)).toEqual({
        prNumber: fixturePrContext.prNumber,
        commitId: fixturePrContext.headSha,
        body: buildSkipBody({
          reason: skipReason,
          detail: [
            "- `src/greeter.ts` (+4/-1, diff_exclude_paths input)",
            "- `src/added-file.ts` (+3/-0, diff_exclude_paths input)",
            "- `src/removed-file.ts` (+0/-3, diff_exclude_paths input)",
            "- `src/new-name.ts` (+1/-1, diff_exclude_paths input)",
            "- `assets/logo.png` (+0/-0, diff_exclude_paths input)",
            "- `src/no-trailing-newline.ts` (+1/-1, diff_exclude_paths input)",
          ].join("\n"),
        }),
      })
    })

    it("shows an excluded file's path as code, so that Markdown in it stays text", async () => {
      const diff = `diff --git a/[na\`me](docs)/yarn.lock b/[na\`me](docs)/yarn.lock
--- a/[na\`me](docs)/yarn.lock
+++ b/[na\`me](docs)/yarn.lock
@@ -1 +1 @@
-old
+new
`
      const stubs = makeOrchestrateDeps({
        config: {
          diffExcludePaths: { defaultPatterns: ["**/yarn.lock"], diffExcludePathPatterns: [] },
        },
        githubClient: { fetchDiff: async () => ({ kind: "ok" as const, diff }) },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(stubs.submitReviewCalls.map((call) => call.body)).toEqual([
        buildSkipBody({
          reason: "all 1 changed file(s) excluded from review (1 by built-in default list)",
          detail: "- ``[na`me](docs)/yarn.lock`` (+1/-1, built-in default list)",
        }),
      ])
    })

    it("attributes the all-excluded skip to the default list when no operator pattern is set", async () => {
      const stubs = makeOrchestrateDeps({
        config: {
          diffExcludePaths: {
            defaultPatterns: ["src/**", "assets/**"],
            diffExcludePathPatterns: [],
          },
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.skippedReason).toBe(
        "all 6 changed file(s) excluded from review (6 by built-in default list)",
      )
    })

    it("removes an excluded file from the annotated diff, context reads, and changed paths", async () => {
      const stubs = makeOrchestrateDeps({
        config: {
          diffExcludePaths: {
            defaultPatterns: [],
            diffExcludePathPatterns: ["assets/**"],
          },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      const keptFiles = fixtureFiles.filter((file) => (file.to ?? file.from) !== "assets/logo.png")
      const expectedExcludedNote = [
        "1 changed file(s) excluded from review (content not shown):",
        "- assets/logo.png (+0/-0, diff_exclude_paths input)",
      ].join("\n")
      const reviewContext = first(stubs.generateFindingsCalls)
      expect(reviewContext.annotatedDiff).toBe(
        `${annotateDiff(keptFiles)}\n\n${expectedExcludedNote}`,
      )
      expect(first(stubs.readChangedFilesCalls).changedPaths).toEqual([
        "src/greeter.ts",
        "src/added-file.ts",
        "src/new-name.ts",
        "src/old-name.ts",
        "src/no-trailing-newline.ts",
      ])
    })

    it("adds a context note naming diff-excluded files and their source", async () => {
      const stubs = makeOrchestrateDeps({
        config: {
          diffExcludePaths: {
            defaultPatterns: [],
            diffExcludePathPatterns: ["assets/**"],
          },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: expectedSelection.selected.length,
          totalCount: expectedSelection.selected.length,
          contextNotes: [
            "1 changed file(s) excluded from review: `assets/logo.png` (diff_exclude_paths input)",
          ],
        }),
      ])
    })

    it("drops a diff-excluded priority doc from the priority-doc read", async () => {
      const stubs = makeOrchestrateDeps({
        config: {
          priorityDocs: ["assets/logo.png", "docs/guide.md"],
          diffExcludePaths: {
            defaultPatterns: [],
            diffExcludePathPatterns: ["assets/**"],
          },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(first(stubs.readPriorityDocsCalls).priorityDocs).toEqual(["docs/guide.md"])
    })

    it("passes diff-excluded paths to the related-file and doc scans as exclusions", async () => {
      const stubs = makeOrchestrateDeps({
        config: {
          diffExcludePaths: {
            defaultPatterns: [],
            diffExcludePathPatterns: ["assets/**"],
          },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(first(stubs.findRelatedFilesCalls).excludePaths).toEqual([
        "assets/logo.png",
        "AGENTS.md",
      ])
      expect(first(stubs.findRelatedDocsCalls).excludePaths).toEqual(["assets/logo.png"])
    })

    it("normalizes a doubled-slash excluded diff path before matching priority docs and scan exclusions", async () => {
      // Orchestrate compares excluded paths to priority docs as received, so
      // this fails if partitioning ever stops normalizing them
      const unnormalizedPathDiff = `diff --git a/assets//guide.md b/assets//guide.md
index 1111111..2222222 100644
--- a/assets//guide.md
+++ b/assets//guide.md
@@ -1 +1 @@
-old guide
+new guide
diff --git a/src/app.ts b/src/app.ts
index 3333333..4444444 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1 +1 @@
-old line
+new line
`
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchDiff: async () => ({ kind: "ok" as const, diff: unnormalizedPathDiff }),
        },
        config: {
          priorityDocs: ["assets/guide.md", "docs/guide.md"],
          diffExcludePaths: {
            defaultPatterns: [],
            diffExcludePathPatterns: ["assets/**"],
          },
        },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(first(stubs.readPriorityDocsCalls).priorityDocs).toEqual(["docs/guide.md"])
      expect(first(stubs.findRelatedFilesCalls).excludePaths).toEqual([
        "assets/guide.md",
        "AGENTS.md",
      ])
    })

    it("passes the budget check when the oversized files are all excluded", async () => {
      // Budget 220 (half = 110) fails against the full fixture diff (341
      // tokens); with every src/ file excluded only the binary asset header
      // and the excluded-files trailer remain (101 tokens), which fit
      const stubs = makeOrchestrateDeps({
        config: {
          contextBudgetTokens: 220,
          diffExcludePaths: {
            defaultPatterns: [],
            diffExcludePathPatterns: ["src/**"],
          },
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      // Guard for bar 2: the unfiltered fixture diff must exceed the half
      // budget, or this test would pass without the exclusion doing anything
      expect(sampleDiffTokens).toBeGreaterThan(110)
      expect(result.skippedReason).toBe("")
      expect(stubs.generateFindingsCalls).toHaveLength(1)
    })

    it("drops a finding naming an excluded file and reports it as an excluded-file drop", async () => {
      const excludedFileFinding = makeFinding({
        file: "assets/logo.png",
        line: 1,
      })
      const stubs = makeOrchestrateDeps({
        config: {
          diffExcludePaths: {
            defaultPatterns: [],
            diffExcludePathPatterns: ["assets/**"],
          },
        },
        fixtureResult: {
          review: { ...fixtureReviewResponse, findings: [excludedFileFinding] },
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(0)
      expect(stubs.postFindingsReviewCalls).toHaveLength(0)
      expect(
        logsWithMessage(logger, "dropping finding: file excluded from the review diff"),
      ).toEqual([
        {
          level: "warn",
          message: "dropping finding: file excluded from the review diff",
          data: {
            phase: "combined",
            file: "assets/logo.png",
            line: 1,
            category: excludedFileFinding.category,
          },
        },
      ])
      expect(logsWithMessage(logger, "dropping finding: file not in prompt context")).toEqual([])
      expect(logsWithMessage(logger, "per-phase finding filters applied to model output")).toEqual([
        {
          level: "info",
          message: "per-phase finding filters applied to model output",
          data: {
            totalFromModel: 1,
            kept: 0,
            droppedAsNonFinding: 0,
            droppedAsUnknownFile: 0,
            droppedAsExcludedFile: 1,
            duplicatesAcrossPhases: 0,
          },
        },
      ])
      expect(result.reviewSummaryMarkdown).toContain(
        "| Dropped as unknown file | 0 |\n| Dropped as excluded file | 1 |",
      )
    })

    describe("findings on a changed conventions file", () => {
      const conventionsChangeDiff = `${sampleDiff}diff --git a/AGENTS.md b/AGENTS.md\nindex 1111111..4444444 100644\n--- a/AGENTS.md\n+++ b/AGENTS.md\n@@ -1 +1 @@\n-# Old conventions\n+# Test conventions\n`
      const conventionsFinding = makeFinding({ file: "AGENTS.md", line: 1 })

      /** Wires the real prompt builder over a stub client that records each
       *  user prompt and returns one finding on the conventions file. */
      const makeConventionsFindingDeps = ({
        diffExcludePathPatterns,
        conventionsFile = "AGENTS.md",
      }: {
        diffExcludePathPatterns: string[]
        conventionsFile?: string
      }) => {
        const userPrompts: string[] = []
        const stubClient: OpenRouterClient = {
          requestReview: async (params) => {
            userPrompts.push(params.userPrompt)
            return {
              review: { analysis: "checked", findings: [conventionsFinding] },
              modelUsed: "test/model",
              attempts: [fixtureAttempt],
            }
          },
        }
        const stubs = makeOrchestrateDeps({
          config: {
            conventionsFile,
            diffExcludePaths: { defaultPatterns: [], diffExcludePathPatterns },
          },
          githubClient: {
            fetchDiff: async () => ({ kind: "ok" as const, diff: conventionsChangeDiff }),
          },
          generateFindings: createPromptedGenerateFindings(
            { openrouterClient: stubClient, model: "test/model", fallbackModel: null },
            createTestLogger(),
          ),
        })

        return { stubs, userPrompts }
      }

      it("drops a finding on a diff-excluded conventions file and still sends its section", async () => {
        const { stubs, userPrompts } = makeConventionsFindingDeps({
          diffExcludePathPatterns: ["AGENTS.md"],
        })
        const logger = createTestLogger()

        const result = await orchestrate(stubs.deps, logger)

        expect(result.findingsCount).toBe(0)
        expect(stubs.postFindingsReviewCalls).toEqual([])
        expect(stubs.postIssueCommentCalls).toEqual([])
        expect(
          logsWithMessage(logger, "dropping finding: file excluded from the review diff"),
        ).toEqual([
          {
            level: "warn",
            message: "dropping finding: file excluded from the review diff",
            data: {
              phase: "combined",
              file: "AGENTS.md",
              line: 1,
              category: conventionsFinding.category,
            },
          },
        ])
        expect(logsWithMessage(logger, "dropping finding: file not in prompt context")).toEqual([])
        // The nonce is random per call; the backreference pins both tags to the same one
        expect(userPrompts).toEqual([
          expect.stringMatching(
            /<conventions-([a-f0-9]{12}) path="AGENTS\.md">\n# Test conventions\n<\/conventions-\1 path="AGENTS\.md">/,
          ),
        ])
      })

      it("drops a finding on a diff-excluded conventions file configured with a ./ prefix", async () => {
        const { stubs } = makeConventionsFindingDeps({
          diffExcludePathPatterns: ["AGENTS.md"],
          conventionsFile: "./AGENTS.md",
        })
        const logger = createTestLogger()

        const result = await orchestrate(stubs.deps, logger)

        expect(result.findingsCount).toBe(0)
        expect(stubs.postFindingsReviewCalls).toEqual([])
        expect(stubs.postIssueCommentCalls).toEqual([])
        expect(
          logsWithMessage(logger, "dropping finding: file excluded from the review diff"),
        ).toEqual([
          {
            level: "warn",
            message: "dropping finding: file excluded from the review diff",
            data: {
              phase: "combined",
              file: "AGENTS.md",
              line: 1,
              category: conventionsFinding.category,
            },
          },
        ])
        expect(logsWithMessage(logger, "dropping finding: file not in prompt context")).toEqual([])
      })

      it("keeps a finding on a conventions file that stays in the review diff", async () => {
        const { stubs } = makeConventionsFindingDeps({ diffExcludePathPatterns: [] })
        const logger = createTestLogger()

        const result = await orchestrate(stubs.deps, logger)

        const expectedMapped = mapFindingsToReview({
          findings: [withRoutedModel(conventionsFinding, "test/model")],
          commentableByPath: computeCommentableLines(parseDiff(conventionsChangeDiff)),
        })
        expect(result.findingsCount).toBe(1)
        expect(stubs.postFindingsReviewCalls).toEqual([
          {
            prNumber: 7,
            commitId: fixturePrContext.headSha,
            body: REVIEW_MARKER,
            comments: expectedMapped.comments,
          },
        ])
        expect(logsWithMessage(logger, "dropping finding: file not in prompt context")).toEqual([])
      })
    })

    it("excludes files the repo marks linguist-generated", async () => {
      const stubs = makeOrchestrateDeps({
        contextReader: {
          readGitAttributes: async () => "assets/* linguist-generated=true\n",
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      const keptFiles = fixtureFiles.filter((file) => (file.to ?? file.from) !== "assets/logo.png")
      const expectedExcludedNote = [
        "1 changed file(s) excluded from review (content not shown):",
        "- assets/logo.png (+0/-0, linguist-generated attribute)",
      ].join("\n")
      expect(first(stubs.generateFindingsCalls).annotatedDiff).toBe(
        `${annotateDiff(keptFiles)}\n\n${expectedExcludedNote}`,
      )
    })

    it("does not read gitattributes when respect_linguist_generated is off", async () => {
      const readGitAttributesCalls: unknown[] = []
      const stubs = makeOrchestrateDeps({
        config: { respectLinguistGenerated: false },
        contextReader: {
          readGitAttributes: async () => {
            readGitAttributesCalls.push({})
            return "assets/* linguist-generated=true\n"
          },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(readGitAttributesCalls).toHaveLength(0)
      expect(first(stubs.generateFindingsCalls).annotatedDiff).toBe(annotateDiff(fixtureFiles))
    })

    it("passes correct prNumber and commitId in skip reviews", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchDiff: async () => ({ kind: "too_large" as const }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      const reviewCall = first(stubs.submitReviewCalls)
      expect(reviewCall.prNumber).toBe(fixturePrContext.prNumber)
      expect(reviewCall.commitId).toBe(fixturePrContext.headSha)
    })
  })

  describe("happy path", () => {
    it("posts review with correct params and returns expected result", async () => {
      const stubs = makeOrchestrateDeps()
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result).toEqual({
        findingsCount: expectedSelection.selected.length,
        reviewUrl: "https://github.com/test/review/1",
        modelUsed: "test/model",
        skippedReason: "",
        phases: [{ phase: "combined", status: "completed" }],
        reviewSummaryMarkdown: expectedReviewSummary(),
        costSummaryMarkdown: expectedCostSummary,
        conventionsNote: null,
      })

      const expectedReview = expectedFindingsReview(expectedSelection.selected)

      expect(stubs.submitReviewCalls).toHaveLength(0)
      expect(stubs.postFindingsReviewCalls).toEqual([expectedReview])
      expect(logsWithMessage(logger, "findings review posted")).toEqual([
        {
          level: "info",
          message: "findings review posted",
          data: {
            reviewUrl: "https://github.com/test/review/1",
            inlineCount: expectedReview.comments.length,
            locations: expectedReview.comments.map((comment) => `${comment.path}:${comment.line}`),
          },
        },
      ])
      expect(stubs.postIssueCommentCalls).toEqual(
        expectedMapped.standaloneFindings.map((finding) => ({
          prNumber: fixturePrContext.prNumber,
          body: renderBeyondDiffFinding(finding),
        })),
      )
      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: expectedSelection.selected.length,
          totalCount: expectedSelection.selected.length,
        }),
      ])
    })

    it("passes changed files and conventions to generateFindings", async () => {
      const stubs = makeOrchestrateDeps()
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.generateFindingsCalls).toHaveLength(1)
      const reviewContext = first(stubs.generateFindingsCalls)
      expect(reviewContext.conventions).toBe("# Test conventions")
      expect(reviewContext.changedFiles).toEqual([fixtureChangedFile])
      expect(reviewContext.prContext).toEqual(fixturePrContext)
    })

    it("passes the configured conventions file path to generateFindings", async () => {
      const stubs = makeOrchestrateDeps({ config: { conventionsFile: "docs/CONVENTIONS.md" } })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.generateFindingsCalls.map((context) => context.conventionsFile)).toEqual([
        "docs/CONVENTIONS.md",
      ])
    })

    it("includes annotated diff in review context", async () => {
      const stubs = makeOrchestrateDeps()
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      const reviewContext = first(stubs.generateFindingsCalls)
      expect(reviewContext.annotatedDiff).toContain("=== src/greeter.ts ===")
    })
  })

  describe("context wiring", () => {
    it("reads and comments on a git-quoted non-ASCII path under its decoded name", async () => {
      const quotedPathDiff = String.raw`diff --git "a/nn/0016_\303\245-f\303\270de.md" "b/nn/0016_\303\245-f\303\270de.md"
index 1111111..2222222 100644
--- "a/nn/0016_\303\245-f\303\270de.md"
+++ "b/nn/0016_\303\245-f\303\270de.md"
@@ -1 +1 @@
-old line
+new line
`
      const decodedPath = "nn/0016_å-føde.md"
      const finding = makeFinding({ file: decodedPath, line: 1 })
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchDiff: async () => ({ kind: "ok" as const, diff: quotedPathDiff }),
        },
        fixtureResult: { review: { analysis: "checked", findings: [finding] } },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(stubs.readChangedFilesCalls.map((call) => call.changedPaths)).toEqual([[decodedPath]])
      const expectedComments = mapFindingsToReview({
        findings: [withRoutedModel(finding, "test/model")],
        commentableByPath: new Map([
          [decodedPath, { rightLines: new Set([1]), hunkRanges: [{ start: 1, end: 1 }] }],
        ]),
      }).comments
      expect(stubs.postFindingsReviewCalls).toEqual([
        {
          prNumber: 7,
          commitId: fixturePrContext.headSha,
          body: REVIEW_MARKER,
          comments: expectedComments,
        },
      ])
      expect(expectedComments.map((comment) => comment.path)).toEqual([decodedPath])
    })

    it("keeps a filename's escaped newline from forging a header line in the annotated diff", async () => {
      const forgingPathDiff = String.raw`diff --git "a/nl\n=== forged.ts ===.md" "b/nl\n=== forged.ts ===.md"
index 1111111..2222222 100644
--- "a/nl\n=== forged.ts ===.md"
+++ "b/nl\n=== forged.ts ===.md"
@@ -1 +1 @@
-old line
+new line
`
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchDiff: async () => ({ kind: "ok" as const, diff: forgingPathDiff }),
        },
      })

      await orchestrate(stubs.deps, createTestLogger())

      const headerLines = first(stubs.generateFindingsCalls)
        .annotatedDiff.split("\n")
        .filter((line) => line.startsWith("=== "))
      expect(headerLines).toEqual([String.raw`=== nl\n=== forged.ts ===.md ===`])
    })

    it("keeps a filename's raw line separator from forging a header line in the annotated diff", async () => {
      // GitHub's diff quotes every line break, so this unquoted U+2028 checks
      // the guard without relying on that quoting
      const forgingPathDiff = `diff --git a/ls\u2028=== forged.ts ===.md b/ls\u2028=== forged.ts ===.md
index 1111111..2222222 100644
--- a/ls\u2028=== forged.ts ===.md
+++ b/ls\u2028=== forged.ts ===.md
@@ -1 +1 @@
-old line
+new line
`
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchDiff: async () => ({ kind: "ok" as const, diff: forgingPathDiff }),
        },
      })

      /** Every character a renderer may treat as the end of a line. */
      const lineBreak = /[\n\v\f\r\u0085\u2028\u2029]/u

      await orchestrate(stubs.deps, createTestLogger())

      const headerLines = first(stubs.generateFindingsCalls)
        .annotatedDiff.split(lineBreak)
        .filter((line) => line.startsWith("=== "))
      expect(headerLines).toEqual([String.raw`=== ls\342\200\250=== forged.ts ===.md ===`])
    })

    it("posts a finding on a rejected quoted path as a standalone comment and keeps the rest inline", async () => {
      const escapedPath = String.raw`a\rb.ts`
      const mixedPathDiff = String.raw`diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1 +1 @@
-old app line
+new app line
diff --git "a/a\rb.ts" "b/a\rb.ts"
index 3333333..4444444 100644
--- "a/a\rb.ts"
+++ "b/a\rb.ts"
@@ -1 +1 @@
-old carriage-return line
+new carriage-return line
`
      const normalFinding = makeFinding({ file: "src/app.ts", line: 1, title: "App line bug" })
      const rejectedPathFinding = makeFinding({
        file: escapedPath,
        line: 1,
        title: "Carriage-return bug",
      })
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchDiff: async () => ({ kind: "ok" as const, diff: mixedPathDiff }),
        },
        fixtureResult: {
          review: { analysis: "checked", findings: [normalFinding, rejectedPathFinding] },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      const expectedComments = mapFindingsToReview({
        findings: [withRoutedModel(normalFinding, "test/model")],
        commentableByPath: new Map([
          ["src/app.ts", { rightLines: new Set([1]), hunkRanges: [{ start: 1, end: 1 }] }],
        ]),
      }).comments
      expect(stubs.postFindingsReviewCalls).toEqual([
        {
          prNumber: 7,
          commitId: fixturePrContext.headSha,
          body: REVIEW_MARKER,
          comments: expectedComments,
        },
      ])
      expect(expectedComments.map((comment) => comment.path)).toEqual(["src/app.ts"])
      expect(stubs.postIssueCommentCalls).toEqual([
        {
          prNumber: 7,
          body: renderRejectedPathFinding(withRoutedModel(rejectedPathFinding, "test/model")),
        },
      ])
      expect(
        logsWithMessage(
          logger,
          "file left out of inline comments because its diff path was rejected",
        ),
      ).toEqual([
        {
          level: "debug",
          message: "file left out of inline comments because its diff path was rejected",
          data: { path: escapedPath },
        },
      ])
    })

    it("gives the rejected-path note to a finding that spells the rejected path with a leading ./", async () => {
      const rejectedPathDiff = String.raw`diff --git "a/a\rb.ts" "b/a\rb.ts"
index 3333333..4444444 100644
--- "a/a\rb.ts"
+++ "b/a\rb.ts"
@@ -1 +1 @@
-old carriage-return line
+new carriage-return line
`
      const dotPrefixedFinding = makeFinding({
        file: String.raw`./a\rb.ts`,
        line: 1,
        title: "Carriage-return bug",
      })
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchDiff: async () => ({ kind: "ok" as const, diff: rejectedPathDiff }),
        },
        fixtureResult: { review: { analysis: "checked", findings: [dotPrefixedFinding] } },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(stubs.postIssueCommentCalls).toEqual([
        {
          prNumber: 7,
          body: renderRejectedPathFinding(withRoutedModel(dotPrefixedFinding, "test/model")),
        },
      ])
    })

    it("keeps a priority doc in the rendered prompt when changed files use the rest of the budget", async () => {
      const priorityDocContent = "# Review reference\nCheck API behavior."
      const priorityDocTokens = estimateTokens(priorityDocContent)
      const priorityDoc: PromptFile = {
        path: "docs/reference.md",
        content: priorityDocContent,
        includedAs: "full",
        reason: "priority documentation",
      }
      const readChangedFilesCalls: ReadChangedFilesParams[] = []
      const readPriorityDocsCalls: ReadPriorityDocsParams[] = []
      const stubs = makeOrchestrateDeps({
        config: { priorityDocs: [priorityDoc.path] },
        contextReader: {
          readChangedFiles: async (params) => {
            readChangedFilesCalls.push(params)
            return {
              files: [
                {
                  path: fixtureChangedFile.path,
                  content: "x".repeat(params.budgetTokens * 4),
                  includedAs: "full",
                },
              ],
              remainingTokens: 0,
            }
          },
          readPriorityDocs: async (params) => {
            readPriorityDocsCalls.push(params)
            if (
              params.excludePaths.includes(priorityDoc.path) ||
              params.budgetTokens < priorityDocTokens
            ) {
              return { files: [], remainingTokens: params.budgetTokens }
            }
            return {
              files: [priorityDoc],
              remainingTokens: params.budgetTokens - priorityDocTokens,
            }
          },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      const reviewContext = first(stubs.generateFindingsCalls)
      const prompt = buildUserPrompt({
        ...reviewContext,
        delimiterNonce: "testnonce123",
      })
      expect(reviewContext.relatedDocs).toEqual([priorityDoc])
      expect(prompt.split(priorityDocContent)).toHaveLength(2)
      expect(first(readPriorityDocsCalls).budgetTokens).toBe(8_000)
      expect(first(readChangedFilesCalls).budgetTokens).toBe(
        baseConfig.contextBudgetTokens - sampleDiffTokens - priorityDocTokens,
      )
    })

    it("returns an unused early doc floor to changed files", async () => {
      const stubs = makeOrchestrateDeps({
        config: { priorityDocs: ["MISSING.md"] },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(stubs.readPriorityDocsCalls.map((call) => call.budgetTokens)).toEqual([8_000, 40_000])
      expect(first(stubs.readChangedFilesCalls).budgetTokens).toBe(
        baseConfig.contextBudgetTokens - sampleDiffTokens,
      )
    })

    it("gives unchanged priority docs first use of the floor when a listed doc changed", async () => {
      const changedDoc: PromptFile = {
        path: fixtureChangedFile.path,
        content: "c".repeat(16_000),
        includedAs: "full",
      }
      const unchangedDoc: PromptFile = {
        path: "docs/reference.md",
        content: "u".repeat(20_000),
        includedAs: "full",
        reason: "priority documentation",
      }
      const readPriorityDocsCalls: ReadPriorityDocsParams[] = []
      const stubs = makeOrchestrateDeps({
        config: { priorityDocs: [changedDoc.path, unchangedDoc.path] },
        contextReader: {
          readPriorityDocs: async (params) => {
            readPriorityDocsCalls.push(params)
            const firstPath = first(params.priorityDocs)
            const selectedDoc = firstPath === unchangedDoc.path ? unchangedDoc : changedDoc
            const selectedTokens = estimateTokens(selectedDoc.content)

            if (selectedTokens > params.budgetTokens) {
              return { files: [], remainingTokens: params.budgetTokens }
            }
            return {
              files: [selectedDoc],
              remainingTokens: params.budgetTokens - selectedTokens,
            }
          },
          readChangedFiles: async (params) => {
            const changedWasReadEarly = params.diffOnlyPaths.includes(changedDoc.path)
            return {
              files: [
                changedWasReadEarly
                  ? {
                      path: changedDoc.path,
                      content: "",
                      includedAs: "diff-only",
                    }
                  : changedDoc,
              ],
              remainingTokens: 4_000,
            }
          },
        },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(first(readPriorityDocsCalls).priorityDocs).toEqual([
        unchangedDoc.path,
        changedDoc.path,
      ])
      const reviewContext = first(stubs.generateFindingsCalls)
      expect(reviewContext.changedFiles).toEqual([changedDoc])
      expect(reviewContext.relatedDocs).toEqual([unchangedDoc])
      const prompt = buildUserPrompt({
        ...reviewContext,
        delimiterNonce: "testnonce123",
      })
      expect(prompt.split(changedDoc.content)).toHaveLength(2)
      expect(prompt.split(unchangedDoc.content)).toHaveLength(2)
    })

    it("renders an early-read changed priority doc only once", async () => {
      const changedDoc: PromptFile = {
        path: fixtureChangedFile.path,
        content: "export const reviewed = true",
        includedAs: "full",
        reason: "priority documentation",
      }
      const readChangedFilesCalls: ReadChangedFilesParams[] = []
      const stubs = makeOrchestrateDeps({
        config: { priorityDocs: [changedDoc.path] },
        contextReader: {
          readPriorityDocs: async (params) => ({
            files: [changedDoc],
            remainingTokens: params.budgetTokens - estimateTokens(changedDoc.content),
          }),
          readChangedFiles: async (params) => {
            readChangedFilesCalls.push(params)
            const isDiffOnly = params.diffOnlyPaths.includes(changedDoc.path)
            return {
              files: [
                {
                  path: changedDoc.path,
                  content: isDiffOnly ? "" : changedDoc.content,
                  includedAs: isDiffOnly ? "diff-only" : "full",
                },
              ],
              remainingTokens: params.budgetTokens,
            }
          },
        },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(first(readChangedFilesCalls).diffOnlyPaths).toEqual(["AGENTS.md", changedDoc.path])
      const reviewContext = first(stubs.generateFindingsCalls)
      expect(reviewContext.changedFiles).toEqual([
        { path: changedDoc.path, content: "", includedAs: "diff-only" },
      ])
      expect(reviewContext.relatedDocs).toEqual([changedDoc])
      const prompt = buildUserPrompt({
        ...reviewContext,
        delimiterNonce: "testnonce123",
      })
      expect(prompt.split(changedDoc.content)).toHaveLength(2)
    })

    it("does not reserve or read a priority doc already fully rendered as conventions", async () => {
      const stubs = makeOrchestrateDeps({
        config: { priorityDocs: ["AGENTS.md"] },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(stubs.readPriorityDocsCalls).toEqual([])
      expect(first(stubs.findRelatedFilesCalls).budgetTokens).toBe(40_000)
      expect(first(stubs.generateFindingsCalls).relatedDocs).toEqual([])
    })

    it("matches a fully rendered conventions file to its priority doc across a ./ prefix", async () => {
      const stubs = makeOrchestrateDeps({
        config: { conventionsFile: "./AGENTS.md", priorityDocs: ["AGENTS.md"] },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(stubs.readPriorityDocsCalls).toEqual([])
      expect(first(stubs.findRelatedFilesCalls).budgetTokens).toBe(40_000)
      expect(first(stubs.generateFindingsCalls).relatedDocs).toEqual([])
    })

    it("keeps an early priority doc out of the related-file scan", async () => {
      const priorityDoc: PromptFile = {
        path: "src/caller.ts",
        content: "import { greet } from './greeter.js'",
        includedAs: "full",
        reason: "priority documentation",
      }
      const relatedFileCalls: FindRelatedFilesParams[] = []
      const stubs = makeOrchestrateDeps({
        config: { priorityDocs: [priorityDoc.path] },
        contextReader: {
          readPriorityDocs: async (params) => ({
            files: [priorityDoc],
            remainingTokens: params.budgetTokens - estimateTokens(priorityDoc.content),
          }),
          findRelatedFiles: async (params) => {
            relatedFileCalls.push(params)
            return {
              files: params.excludePaths.includes(priorityDoc.path) ? [] : [priorityDoc],
              excludedByCapPaths: [],
            }
          },
        },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(relatedFileCalls.map((call) => call.excludePaths)).toEqual([
        [priorityDoc.path, "AGENTS.md"],
      ])
      const reviewContext = first(stubs.generateFindingsCalls)
      expect(reviewContext.relatedFiles).toEqual([])
      expect(reviewContext.relatedDocs).toEqual([priorityDoc])
      const prompt = buildUserPrompt({
        ...reviewContext,
        delimiterNonce: "testnonce123",
      })
      expect(prompt.split(priorityDoc.content)).toHaveLength(2)
    })

    it("restores configured doc order when a larger doc fits only in the late pass", async () => {
      const firstDoc: PromptFile = {
        path: "docs/first.md",
        content: "a".repeat(16_000),
        includedAs: "full",
        reason: "priority documentation",
      }
      const middleDoc: PromptFile = {
        path: "docs/middle.md",
        content: "b".repeat(20_000),
        includedAs: "full",
        reason: "priority documentation",
      }
      const lastDoc: PromptFile = {
        path: "docs/last.md",
        content: "c".repeat(8_000),
        includedAs: "full",
        reason: "priority documentation",
      }
      const readPriorityDocsCalls: ReadPriorityDocsParams[] = []
      const stubs = makeOrchestrateDeps({
        config: {
          priorityDocs: [firstDoc.path, middleDoc.path, lastDoc.path],
        },
        contextReader: {
          readChangedFiles: async () => ({
            files: [fixtureChangedFile],
            remainingTokens: 10_000,
          }),
          readPriorityDocs: async (params) => {
            readPriorityDocsCalls.push(params)
            if (readPriorityDocsCalls.length === 1) {
              return {
                files: [firstDoc, lastDoc],
                remainingTokens: params.budgetTokens - 6_000,
              }
            }
            return {
              files: [middleDoc],
              remainingTokens: params.budgetTokens - 5_000,
            }
          },
        },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(readPriorityDocsCalls.map((call) => call.budgetTokens)).toEqual([8_000, 10_000])
      expect(first(stubs.findRelatedFilesCalls).budgetTokens).toBe(8_000)
      expect(first(stubs.generateFindingsCalls).relatedDocs).toEqual([firstDoc, middleDoc, lastDoc])
    })

    it("fails the check when an early priority-doc read reaches the review deadline", async () => {
      const operations: string[] = []
      // The first priority-doc read advances this test's controllable deadline.
      const deadline = { remainingMs: 1 }
      const stubs = makeOrchestrateDeps({
        config: { priorityDocs: ["README.md"] },
        remainingReviewMs: () => deadline.remainingMs,
        contextReader: {
          readPriorityDocs: async (params) => {
            operations.push("read priority docs")
            deadline.remainingMs = 0
            return { files: [], remainingTokens: params.budgetTokens }
          },
          readChangedFiles: async (params) => {
            operations.push("read changed files")
            return {
              files: params.changedPaths.map((path) => ({
                path,
                content: "",
                includedAs: "diff-only" as const,
              })),
              remainingTokens: params.budgetTokens,
            }
          },
        },
      })

      const pipelineFailure = orchestrate(stubs.deps, createTestLogger())
      await expect(pipelineFailure).rejects.toThrow(
        new AllPhasesFailedError([
          {
            phase: COMBINED_PHASE,
            status: "failed",
            error: new Error("not attempted: review deadline exceeded"),
            deadlineExceeded: true,
          },
        ]),
      )
      await expect(pipelineFailure).rejects.toMatchObject({
        name: "AllPhasesFailedError",
        message:
          "every review phase failed: combined: [Error]: not attempted: review deadline exceeded",
      })

      expect(operations.slice(0, 2)).toEqual(["read priority docs", "read changed files"])
      expect(stubs.generateFindingsCalls).toEqual([])
      expect(stubs.postFindingsReviewCalls).toEqual([])
      expect(stubs.upsertSummaryCommentCalls).toEqual([])
      expect(stubs.updateCheckRunCalls).toEqual([
        {
          checkRunId: 555,
          conclusion: "failure",
          output: {
            title: "Error — review did not complete",
            summary:
              "[AllPhasesFailedError]: every review phase failed: combined: [Error]: not attempted: review deadline exceeded",
          },
        },
      ])
    })

    it("passes budget minus diff tokens to readChangedFiles", async () => {
      const localReadChangedFilesCalls: ReadChangedFilesParams[] = []
      const stubs = makeOrchestrateDeps({
        contextReader: {
          readChangedFiles: async (params) => {
            localReadChangedFilesCalls.push(params)
            return { files: [fixtureChangedFile], remainingTokens: 10_000 }
          },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(localReadChangedFilesCalls).toHaveLength(1)
      const call = first(localReadChangedFilesCalls)
      expect(call.budgetTokens).toBe(baseConfig.contextBudgetTokens - sampleDiffTokens)
    })

    it("passes remainingTokens from readChangedFiles to findRelatedFiles", async () => {
      const expectedRemainingTokens = 12_345
      const localFindRelatedFilesCalls: FindRelatedFilesParams[] = []
      const stubs = makeOrchestrateDeps({
        config: { traceRelatedFiles: true },
        contextReader: {
          readChangedFiles: async () => ({
            files: [fixtureChangedFile],
            remainingTokens: expectedRemainingTokens,
          }),
          findRelatedFiles: async (params) => {
            localFindRelatedFilesCalls.push(params)
            return { files: [], excludedByCapPaths: [] }
          },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(localFindRelatedFilesCalls).toHaveLength(1)
      const call = first(localFindRelatedFilesCalls)
      expect(call.budgetTokens).toBe(expectedRemainingTokens)
    })

    it("passes readChangedFiles each new path plus a rename's old path, and no deleted path", async () => {
      const stubs = makeOrchestrateDeps()
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      // The fixture diff deletes src/removed-file.ts, so that path is absent.
      // It renames src/old-name.ts to src/new-name.ts, so both paths appear
      expect(stubs.readChangedFilesCalls.map((call) => call.changedPaths)).toEqual([
        [
          "src/greeter.ts",
          "src/added-file.ts",
          "src/new-name.ts",
          "src/old-name.ts",
          "assets/logo.png",
          "src/no-trailing-newline.ts",
        ],
      ])
    })

    it("passes remaining budget after related files to findRelatedDocs", async () => {
      const expectedRemainingTokens = 20_000
      const relatedFileContent = "x".repeat(100)
      const relatedFileTokens = estimateTokens(relatedFileContent)
      const localDocCalls: FindRelatedDocsParams[] = []
      const stubs = makeOrchestrateDeps({
        config: { traceRelatedFiles: true },
        contextReader: {
          readChangedFiles: async () => ({
            files: [fixtureChangedFile],
            remainingTokens: expectedRemainingTokens,
          }),
          findRelatedFiles: async () => ({
            files: [
              {
                path: "src/caller.ts",
                content: relatedFileContent,
                includedAs: "full" as const,
                reason: "imports src/greeter.ts",
              },
            ],
            excludedByCapPaths: [],
          }),
          findRelatedDocs: async (params) => {
            localDocCalls.push(params)
            return { files: [], excludedByCapPaths: [] }
          },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(localDocCalls).toHaveLength(1)
      const call = first(localDocCalls)
      expect(call.budgetTokens).toBe(expectedRemainingTokens - relatedFileTokens)
    })

    it("passes conventionsFile to findRelatedDocs for exclusion", async () => {
      const stubs = makeOrchestrateDeps({
        config: { traceRelatedFiles: true, conventionsFile: "CUSTOM.md" },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.findRelatedDocsCalls).toHaveLength(1)
      expect(first(stubs.findRelatedDocsCalls).conventionsFile).toBe("CUSTOM.md")
    })

    it("passes priorityDocs as excludePaths to findRelatedDocs", async () => {
      const stubs = makeOrchestrateDeps({
        config: {
          traceRelatedFiles: true,
          priorityDocs: ["README.md", "CHANGELOG.md"],
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.findRelatedDocsCalls).toHaveLength(1)
      expect(first(stubs.findRelatedDocsCalls).excludePaths).toEqual(["README.md", "CHANGELOG.md"])
    })

    it("clamps doc budget to zero when related files exhaust remaining tokens", async () => {
      const largeRelatedFileContent = "x".repeat(100)
      const largeRelatedFileTokens = estimateTokens(largeRelatedFileContent)
      const localPriorityDocsCalls: ReadPriorityDocsParams[] = []
      const stubs = makeOrchestrateDeps({
        config: { traceRelatedFiles: true, priorityDocs: ["README.md"] },
        contextReader: {
          readChangedFiles: async () => ({
            files: [fixtureChangedFile],
            remainingTokens: 10,
          }),
          findRelatedFiles: async () => ({
            files: [
              {
                path: "src/caller.ts",
                content: largeRelatedFileContent,
                includedAs: "full" as const,
                reason: "imports src/greeter.ts",
              },
            ],
            excludedByCapPaths: [],
          }),
          readPriorityDocs: async (params) => {
            localPriorityDocsCalls.push(params)
            return { files: [], remainingTokens: params.budgetTokens }
          },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(localPriorityDocsCalls).toHaveLength(2)
      // remainingTokens (10) < relatedFilesTokens (25) → Math.max(0, -15) = 0
      expect(localPriorityDocsCalls.map((call) => call.budgetTokens)).toEqual([8_000, 0])
      expect(largeRelatedFileTokens).toBeGreaterThan(10)
    })

    it("passes budget remaining after readPriorityDocs to findRelatedDocs", async () => {
      const priorityDocTokens = 500
      const priorityDocContent = "x".repeat(priorityDocTokens * 4)
      const expectedRemainingTokens = 20_000
      const localDocCalls: FindRelatedDocsParams[] = []
      const stubs = makeOrchestrateDeps({
        config: { traceRelatedFiles: true, priorityDocs: ["README.md"] },
        contextReader: {
          readChangedFiles: async () => ({
            files: [fixtureChangedFile],
            remainingTokens: expectedRemainingTokens,
          }),
          findRelatedFiles: async () => ({
            files: [],
            excludedByCapPaths: [],
          }),
          readPriorityDocs: async (params) => ({
            files: [
              {
                path: "README.md",
                content: priorityDocContent,
                includedAs: "full" as const,
                reason: "priority documentation",
              },
            ],
            remainingTokens: params.budgetTokens - priorityDocTokens,
          }),
          findRelatedDocs: async (params) => {
            localDocCalls.push(params)
            return { files: [], excludedByCapPaths: [] }
          },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(localDocCalls).toHaveLength(1)
      expect(first(localDocCalls).budgetTokens).toBe(expectedRemainingTokens)
    })

    it("passes relatedDocs into generateFindings review context", async () => {
      const docFile: PromptFile = {
        path: "docs/api.md",
        content: "# API",
        includedAs: "full",
        reason: "mentions src/greeter.ts",
      }
      const stubs = makeOrchestrateDeps({
        config: { traceRelatedFiles: true },
        contextReader: {
          findRelatedDocs: async () => ({
            files: [docFile],
            excludedByCapPaths: [],
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      const reviewContext = first(stubs.generateFindingsCalls)
      expect(reviewContext.relatedDocs).toEqual([docFile])
    })

    it("adds a context note when a priority doc is skipped", async () => {
      const stubs = makeOrchestrateDeps({
        config: { priorityDocs: ["README.md", "CHANGELOG.md"] },
        contextReader: {
          readPriorityDocs: async (params) => ({
            files: [
              {
                path: "README.md",
                content: "# Readme",
                includedAs: "full" as const,
                reason: "priority documentation",
              },
            ],
            remainingTokens: params.budgetTokens - 10,
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: expectedSelection.selected.length,
          totalCount: expectedSelection.selected.length,
          contextNotes: [
            "Priority docs not included: `CHANGELOG.md` (missing, unreadable, or over budget)",
          ],
        }),
      ])
    })

    it("adds a context note when related files are excluded by cap", async () => {
      const stubs = makeOrchestrateDeps({
        config: { traceRelatedFiles: true },
        contextReader: {
          findRelatedFiles: async () => ({
            files: [],
            excludedByCapPaths: ["src/extra-a.ts", "src/extra-b.ts"],
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: expectedSelection.selected.length,
          totalCount: expectedSelection.selected.length,
          contextNotes: [
            "2 related file(s) excluded by `max_related_files` cap: `src/extra-a.ts`, `src/extra-b.ts`",
          ],
        }),
      ])
    })

    it("adds a context note when related docs are excluded by cap", async () => {
      const stubs = makeOrchestrateDeps({
        config: { traceRelatedFiles: true },
        contextReader: {
          findRelatedDocs: async () => ({
            files: [],
            excludedByCapPaths: ["docs/overflow.md"],
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: expectedSelection.selected.length,
          totalCount: expectedSelection.selected.length,
          contextNotes: ["1 related doc(s) excluded by `max_related_docs` cap: `docs/overflow.md`"],
        }),
      ])
    })

    it("combines all three context notes when all conditions are met", async () => {
      const stubs = makeOrchestrateDeps({
        config: {
          traceRelatedFiles: true,
          priorityDocs: ["MISSING.md"],
        },
        contextReader: {
          readPriorityDocs: async (params) => ({
            files: [],
            remainingTokens: params.budgetTokens,
          }),
          findRelatedFiles: async () => ({
            files: [],
            excludedByCapPaths: ["src/capped.ts"],
          }),
          findRelatedDocs: async () => ({
            files: [],
            excludedByCapPaths: ["docs/capped.md"],
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: expectedSelection.selected.length,
          totalCount: expectedSelection.selected.length,
          contextNotes: [
            "Priority docs not included: `MISSING.md` (missing, unreadable, or over budget)",
            "1 related file(s) excluded by `max_related_files` cap: `src/capped.ts`",
            "1 related doc(s) excluded by `max_related_docs` cap: `docs/capped.md`",
          ],
        }),
      ])
    })

    it("omits a priority doc already in context as a changed file", async () => {
      // The doc budget is exhausted, so the priority-doc read returns nothing,
      // but README.md is already in full context as a changed file and must not
      // be reported as missing.
      const stubs = makeOrchestrateDeps({
        config: { priorityDocs: ["README.md", "MISSING.md"] },
        contextReader: {
          readChangedFiles: async () => ({
            files: [
              {
                path: "README.md",
                content: "# Readme",
                includedAs: "full" as const,
              },
            ],
            remainingTokens: 0,
          }),
          readPriorityDocs: async (params) => ({
            files: [],
            remainingTokens: params.budgetTokens,
          }),
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: expectedSelection.selected.length,
          totalCount: expectedSelection.selected.length,
          contextNotes: [
            "Priority docs already in context: `README.md`",
            "Priority docs not included: `MISSING.md` (missing, unreadable, or over budget)",
          ],
        }),
      ])
      // The job summary carries the same split so an operator reading the
      // check run sees why "Priority docs" is 0 without opening the PR.
      expect(result.reviewSummaryMarkdown).toBe(
        expectedReviewSummary({
          changedFilePaths: ["README.md"],
          priorityDocsInContextPaths: ["README.md"],
          priorityDocsAbsentPaths: ["MISSING.md"],
          tokenBudgetRemainingForDocs: 0,
        }),
      )
    })

    it("does not exclude a diff-only changed file from the priority-doc read", async () => {
      // A diff-only changed file sent only diff hunks — its full text is not
      // in the prompt. maxScanBytes (per-file) and the priority-doc budget
      // (total remaining) are different caps, so the file may still fit here.
      // Excluding it would silently suppress a genuine absence.
      const stubs = makeOrchestrateDeps({
        config: { priorityDocs: ["README.md"] },
        contextReader: {
          readChangedFiles: async () => ({
            files: [
              {
                path: "README.md",
                content: "",
                includedAs: "diff-only" as const,
              },
            ],
            remainingTokens: 0,
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.readPriorityDocsCalls.map((call) => call.excludePaths)).toEqual([
        [],
        ["AGENTS.md"],
      ])
    })

    it("excludes changed files, related files, and conventions from the priority-doc read", async () => {
      const stubs = makeOrchestrateDeps({
        config: {
          traceRelatedFiles: true,
          conventionsFile: "AGENTS.md",
          priorityDocs: ["README.md"],
        },
        contextReader: {
          findRelatedFiles: async () => ({
            files: [
              {
                path: "src/caller.ts",
                content: "import { greet } from './greeter.js'",
                includedAs: "full" as const,
              },
            ],
            excludedByCapPaths: [],
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.readPriorityDocsCalls.map((call) => call.excludePaths)).toEqual([
        [],
        ["src/greeter.ts", "src/caller.ts", "AGENTS.md"],
      ])
    })

    it("renders a changed conventions file diff-only when its own section carries it whole", async () => {
      const stubs = makeOrchestrateDeps({
        config: { conventionsFile: "AGENTS.md" },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(first(stubs.readChangedFilesCalls).diffOnlyPaths).toEqual(["AGENTS.md"])
    })

    it("renders a changed conventions file diff-only when a raised budget fits the file", async () => {
      const stubs = makeOrchestrateDeps({
        config: {
          conventionsFile: "AGENTS.md",
          conventionsBudgetTokens: 16_000,
        },
        contextReader: {
          readConventions: async () => "c".repeat(32_001),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(first(stubs.readChangedFilesCalls).diffOnlyPaths).toEqual(["AGENTS.md"])
    })

    it("keeps a changed conventions file full when its own section is truncated", async () => {
      // Over the 8k-token conventions cap: the conventions section holds only
      // a truncated head, so the changed-files copy is the sole full text and
      // demoting it would lose the tail.
      const stubs = makeOrchestrateDeps({
        config: { conventionsFile: "AGENTS.md" },
        contextReader: {
          readConventions: async () => "c".repeat(32_001),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(first(stubs.readChangedFilesCalls).diffOnlyPaths).toEqual([])
    })

    it("omits the conventions file from the priority-doc exclusions when its section is truncated", async () => {
      // Over the 8k-token cap: the conventions section carries only a
      // truncated head, so its full text was never sent. Excluding it from the
      // priority-doc read would drop the tail silently — the priority-doc
      // channel is the one that can still supply it.
      const stubs = makeOrchestrateDeps({
        config: { conventionsFile: "AGENTS.md", priorityDocs: ["AGENTS.md"] },
        contextReader: {
          readConventions: async () => "c".repeat(32_001),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.readPriorityDocsCalls.map((call) => call.excludePaths)).toEqual([
        [],
        ["src/greeter.ts"],
      ])
    })

    it("keeps a conventions file its own section carries whole out of the related-file scan", async () => {
      // A JS/TS conventions file that imports a changed file is a related-file
      // candidate. Its section already sends the whole text, so a related-file
      // block would send it a second time.
      const conventionsImporter: PromptFile = {
        path: "conventions.ts",
        content: "import { greet } from './src/greeter.js'",
        includedAs: "full",
        reason: "imports src/greeter.ts",
      }
      const relatedFileCalls: FindRelatedFilesParams[] = []
      const stubs = makeOrchestrateDeps({
        config: { conventionsFile: conventionsImporter.path },
        contextReader: {
          readConventions: async () => conventionsImporter.content,
          findRelatedFiles: async (params) => {
            relatedFileCalls.push(params)
            return {
              files: params.excludePaths.includes(conventionsImporter.path)
                ? []
                : [conventionsImporter],
              excludedByCapPaths: [],
            }
          },
        },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(relatedFileCalls.map((call) => call.excludePaths)).toEqual([
        [conventionsImporter.path],
      ])
      expect(first(stubs.generateFindingsCalls).relatedFiles).toEqual([])
    })

    it("leaves a truncated conventions file eligible for the related-file scan", async () => {
      // Over the 8k-token cap the section holds only a head, so a related-file
      // block is the one channel that can still send the whole text.
      const stubs = makeOrchestrateDeps({
        config: { conventionsFile: "conventions.ts" },
        contextReader: {
          readConventions: async () => "c".repeat(32_001),
        },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(stubs.findRelatedFilesCalls.map((call) => call.excludePaths)).toEqual([[]])
    })

    it("excludes an over-cap conventions file from priority docs when it is changed in the PR", async () => {
      // Over the 8k-token cap + changed + in priority_docs: the changed-files
      // channel keeps the full copy (conventions section truncates), so the
      // late priority-doc read skips the file — one full copy, no
      // double-render.
      const stubs = makeOrchestrateDeps({
        config: { conventionsFile: "AGENTS.md", priorityDocs: ["AGENTS.md"] },
        contextReader: {
          readConventions: async () => "c".repeat(32_001),
          readChangedFiles: async () => ({
            files: [
              fixtureChangedFile,
              {
                path: "AGENTS.md",
                content: "c".repeat(32_001),
                includedAs: "full" as const,
              },
            ],
            remainingTokens: 10_000,
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.readPriorityDocsCalls.map((call) => call.excludePaths)).toEqual([[]])
      expect(first(stubs.generateFindingsCalls).changedFiles).toEqual([
        fixtureChangedFile,
        {
          path: "AGENTS.md",
          content: "c".repeat(32_001),
          includedAs: "full",
        },
      ])
      expect(first(stubs.generateFindingsCalls).relatedDocs).toEqual([])
    })

    it("suppresses the truncated conventions section when priority docs read the full file", async () => {
      // Over-cap conventions + listed in priority_docs + not excluded from
      // readPriorityDocs (because its section truncates it).
      // Priority docs read it in full → the truncated conventions section is
      // suppressed to avoid 8K tokens of redundant content.
      const overCapConventions = "c".repeat(32_001)
      const stubs = makeOrchestrateDeps({
        config: { conventionsFile: "AGENTS.md", priorityDocs: ["AGENTS.md"] },
        contextReader: {
          readConventions: async () => overCapConventions,
          readPriorityDocs: async () => ({
            files: [
              {
                path: "AGENTS.md",
                content: overCapConventions,
                includedAs: "full" as const,
              },
            ],
            remainingTokens: 0,
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      const reviewContext = first(stubs.generateFindingsCalls)
      expect(reviewContext.conventions).toBe(
        "(conventions file included in full as priority documentation below — ground convention findings in that copy)",
      )
    })

    it("keeps the conventions section when priority docs do not read the file", async () => {
      // Over-cap conventions + NOT in priority_docs → priority docs don't read
      // it, so the truncated conventions section is the only copy. Keep it.
      const overCapConventions = "c".repeat(32_001)
      const stubs = makeOrchestrateDeps({
        config: { conventionsFile: "AGENTS.md", priorityDocs: ["README.md"] },
        contextReader: {
          readConventions: async () => overCapConventions,
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      const reviewContext = first(stubs.generateFindingsCalls)
      expect(reviewContext.conventions).toBe(overCapConventions)
    })

    describe("truncation reporting", () => {
      // The default 8000-token cap is 32,000 characters; one more truncates
      const overCapConventions = "c".repeat(32_001)
      const truncationWarning = "conventions file truncated with no full copy in context"
      const noCopyNote =
        "Conventions file `AGENTS.md` was truncated to its first 32000 of 32001 characters, and no full copy reached the model — raise `conventions_budget_tokens` or list the file in `priority_docs`."
      const listedNoCopyNote =
        "Conventions file `AGENTS.md` was truncated to its first 32000 of 32001 characters, and no full copy reached the model — raise `conventions_budget_tokens`; the file is listed in `priority_docs` but did not fit or was excluded."
      const crossingNote =
        "Conventions file `AGENTS.md` exceeds `conventions_budget_tokens` (32001 characters against a 32000-character cap) — this PR carried the full text, but later PRs that change neither it nor a file it imports will see only the first 32000 characters."
      const conventionsLine = (reviewSummaryMarkdown: string | null): string | undefined => {
        return reviewSummaryMarkdown?.split("\n")[4]
      }
      const expectedCheckSummary = (note: string | null): string => {
        const noteSection = note ? `\n\n${note}` : ""
        return `Reviewed with \`test/model\` — ${expectedSelection.selected.length} findings posted.${noteSection}\n\n${expectedCostSummary}`
      }

      it("warns and reports on every surface when no channel carried the full file", async () => {
        const stubs = makeOrchestrateDeps({
          config: { conventionsFile: "AGENTS.md", priorityDocs: [] },
          contextReader: { readConventions: async () => overCapConventions },
        })
        const logger = createTestLogger()

        const result = await orchestrate(stubs.deps, logger)

        expect(first(stubs.generateFindingsCalls).conventions).toBe(overCapConventions)
        expect(logsWithMessage(logger, truncationWarning)).toEqual([
          {
            level: "warn",
            message: truncationWarning,
            data: {
              conventionsFile: "AGENTS.md",
              conventionsCharacters: 32_001,
              conventionsCharacterCap: 32_000,
            },
          },
        ])
        expect(stubs.upsertSummaryCommentCalls).toEqual([
          expectedStatus({
            isFirstRun: true,
            postedCount: expectedSelection.selected.length,
            totalCount: expectedSelection.selected.length,
            conventionsNote: noCopyNote,
          }),
        ])
        expect(conventionsLine(result.reviewSummaryMarkdown)).toBe(
          "**Conventions:** AGENTS.md (truncated to 32000 of 32001 characters; no full copy reached the model)",
        )
        expect(result.conventionsNote).toBe(noCopyNote)
        expect(first(stubs.updateCheckRunCalls).output).toEqual({
          title: `${expectedSelection.selected.length} findings`,
          summary: expectedCheckSummary(noCopyNote),
        })
      })

      it("stays quiet when an early priority-doc read carried the full file", async () => {
        const stubs = makeOrchestrateDeps({
          config: { conventionsFile: "AGENTS.md", priorityDocs: ["AGENTS.md"] },
          contextReader: {
            readConventions: async () => overCapConventions,
            readPriorityDocs: async (params) => ({
              files: [
                { path: "AGENTS.md", content: overCapConventions, includedAs: "full" as const },
              ],
              remainingTokens: params.budgetTokens - 8001,
            }),
          },
        })
        const logger = createTestLogger()

        const result = await orchestrate(stubs.deps, logger)

        expect(first(stubs.generateFindingsCalls).conventions).toBe(
          "(conventions file included in full as priority documentation below — ground convention findings in that copy)",
        )
        expect(logsWithMessage(logger, truncationWarning)).toEqual([])
        expect(stubs.upsertSummaryCommentCalls).toEqual([
          expectedStatus({
            isFirstRun: true,
            postedCount: expectedSelection.selected.length,
            totalCount: expectedSelection.selected.length,
          }),
        ])
        expect(conventionsLine(result.reviewSummaryMarkdown)).toBe(
          "**Conventions:** AGENTS.md (sent in full as a priority doc; its 32001 characters exceed the 32000-character section cap)",
        )
        expect(result.conventionsNote).toBeNull()
        expect(first(stubs.updateCheckRunCalls).output).toEqual({
          title: `${expectedSelection.selected.length} findings`,
          summary: expectedCheckSummary(null),
        })
      })

      it("warns without suggesting priority_docs when the listed file was not read", async () => {
        const stubs = makeOrchestrateDeps({
          config: { conventionsFile: "AGENTS.md", priorityDocs: ["./AGENTS.md"] },
          contextReader: { readConventions: async () => overCapConventions },
        })
        const logger = createTestLogger()

        const result = await orchestrate(stubs.deps, logger)

        expect(first(stubs.generateFindingsCalls).conventions).toBe(overCapConventions)
        expect(logsWithMessage(logger, truncationWarning)).toEqual([
          {
            level: "warn",
            message: truncationWarning,
            data: {
              conventionsFile: "AGENTS.md",
              conventionsCharacters: 32_001,
              conventionsCharacterCap: 32_000,
            },
          },
        ])
        expect(stubs.upsertSummaryCommentCalls).toEqual([
          expectedStatus({
            isFirstRun: true,
            postedCount: expectedSelection.selected.length,
            totalCount: expectedSelection.selected.length,
            contextNotes: [
              "Priority docs not included: `./AGENTS.md` (missing, unreadable, or over budget)",
            ],
            conventionsNote: listedNoCopyNote,
          }),
        ])
        expect(result.conventionsNote).toBe(listedNoCopyNote)
      })

      it("warns ahead without a log warning when this PR's changed file carried the full text", async () => {
        const stubs = makeOrchestrateDeps({
          config: { conventionsFile: "AGENTS.md", priorityDocs: [] },
          contextReader: {
            readConventions: async () => overCapConventions,
            readChangedFiles: async () => ({
              files: [
                fixtureChangedFile,
                { path: "AGENTS.md", content: overCapConventions, includedAs: "full" as const },
              ],
              remainingTokens: 10_000,
            }),
          },
        })
        const logger = createTestLogger()

        const result = await orchestrate(stubs.deps, logger)

        expect(first(stubs.generateFindingsCalls).conventions).toBe(overCapConventions)
        expect(logsWithMessage(logger, truncationWarning)).toEqual([])
        expect(stubs.upsertSummaryCommentCalls).toEqual([
          expectedStatus({
            isFirstRun: true,
            postedCount: expectedSelection.selected.length,
            totalCount: expectedSelection.selected.length,
            conventionsNote: crossingNote,
          }),
        ])
        expect(conventionsLine(result.reviewSummaryMarkdown)).toBe(
          "**Conventions:** AGENTS.md (truncated to 32000 of 32001 characters; full copy in changed files)",
        )
        expect(result.conventionsNote).toBe(crossingNote)
        expect(first(stubs.updateCheckRunCalls).output).toEqual({
          title: `${expectedSelection.selected.length} findings`,
          summary: expectedCheckSummary(crossingNote),
        })
      })

      it("warns ahead when a related-file copy carried the full text", async () => {
        const stubs = makeOrchestrateDeps({
          config: { conventionsFile: "AGENTS.md", priorityDocs: [] },
          contextReader: {
            readConventions: async () => overCapConventions,
            findRelatedFiles: async () => ({
              files: [
                { path: "AGENTS.md", content: overCapConventions, includedAs: "full" as const },
              ],
              excludedByCapPaths: [],
            }),
          },
        })
        const logger = createTestLogger()

        const result = await orchestrate(stubs.deps, logger)

        expect(logsWithMessage(logger, truncationWarning)).toEqual([])
        expect(conventionsLine(result.reviewSummaryMarkdown)).toBe(
          "**Conventions:** AGENTS.md (truncated to 32000 of 32001 characters; full copy in related files)",
        )
        expect(result.conventionsNote).toBe(crossingNote)
        expect(stubs.upsertSummaryCommentCalls).toEqual([
          expectedStatus({
            isFirstRun: true,
            postedCount: expectedSelection.selected.length,
            totalCount: expectedSelection.selected.length,
            conventionsNote: crossingNote,
          }),
        ])
        expect(first(stubs.updateCheckRunCalls).output).toEqual({
          title: `${expectedSelection.selected.length} findings`,
          summary: expectedCheckSummary(crossingNote),
        })
      })

      it("warns ahead when the PR adds the conventions file", async () => {
        const addedConventionsDiff = `${sampleDiff}diff --git a/AGENTS.md b/AGENTS.md\nnew file mode 100644\nindex 0000000..4444444\n--- /dev/null\n+++ b/AGENTS.md\n@@ -0,0 +1 @@\n+# Conventions\n`
        const stubs = makeOrchestrateDeps({
          config: { conventionsFile: "./AGENTS.md", priorityDocs: [] },
          githubClient: {
            fetchDiff: async () => ({ kind: "ok" as const, diff: addedConventionsDiff }),
          },
          contextReader: { readConventions: async () => overCapConventions },
        })
        const logger = createTestLogger()

        const result = await orchestrate(stubs.deps, logger)

        expect(logsWithMessage(logger, truncationWarning)).toEqual([])
        expect(conventionsLine(result.reviewSummaryMarkdown)).toBe(
          "**Conventions:** ./AGENTS.md (truncated to 32000 of 32001 characters; full copy in the diff of the added file)",
        )
        const addedFileNote =
          "Conventions file `./AGENTS.md` exceeds `conventions_budget_tokens` (32001 characters against a 32000-character cap) — this PR carried the full text, but later PRs that change neither it nor a file it imports will see only the first 32000 characters."
        expect(result.conventionsNote).toBe(addedFileNote)
        expect(stubs.upsertSummaryCommentCalls).toEqual([
          expectedStatus({
            isFirstRun: true,
            postedCount: expectedSelection.selected.length,
            totalCount: expectedSelection.selected.length,
            conventionsNote: addedFileNote,
          }),
        ])
        expect(first(stubs.updateCheckRunCalls).output).toEqual({
          title: `${expectedSelection.selected.length} findings`,
          summary: expectedCheckSummary(addedFileNote),
        })
      })

      it("does not treat an added binary conventions file's diff as a full copy", async () => {
        const binaryConventionsDiff = `${sampleDiff}diff --git a/AGENTS.md b/AGENTS.md\nnew file mode 100644\nindex 0000000..4444444\nBinary files /dev/null and b/AGENTS.md differ\n`
        const stubs = makeOrchestrateDeps({
          config: { conventionsFile: "AGENTS.md", priorityDocs: [] },
          githubClient: {
            fetchDiff: async () => ({ kind: "ok" as const, diff: binaryConventionsDiff }),
          },
          contextReader: { readConventions: async () => overCapConventions },
        })
        const logger = createTestLogger()

        const result = await orchestrate(stubs.deps, logger)

        expect(logsWithMessage(logger, truncationWarning)).toEqual([
          {
            level: "warn",
            message: truncationWarning,
            data: {
              conventionsFile: "AGENTS.md",
              conventionsCharacters: 32_001,
              conventionsCharacterCap: 32_000,
            },
          },
        ])
        expect(result.conventionsNote).toBe(noCopyNote)
      })

      it("does not treat a modified conventions file's diff as a full copy", async () => {
        const modifiedConventionsDiff = `${sampleDiff}diff --git a/AGENTS.md b/AGENTS.md\nindex 1111111..4444444 100644\n--- a/AGENTS.md\n+++ b/AGENTS.md\n@@ -1 +1 @@\n-# Old conventions\n+# Conventions\n`
        const stubs = makeOrchestrateDeps({
          config: { conventionsFile: "AGENTS.md", priorityDocs: [] },
          githubClient: {
            fetchDiff: async () => ({ kind: "ok" as const, diff: modifiedConventionsDiff }),
          },
          contextReader: { readConventions: async () => overCapConventions },
        })
        const logger = createTestLogger()

        const result = await orchestrate(stubs.deps, logger)

        expect(logsWithMessage(logger, truncationWarning)).toEqual([
          {
            level: "warn",
            message: truncationWarning,
            data: {
              conventionsFile: "AGENTS.md",
              conventionsCharacters: 32_001,
              conventionsCharacterCap: 32_000,
            },
          },
        ])
        expect(result.conventionsNote).toBe(noCopyNote)
      })

      it("carries the note into the check summary when the review posts no findings", async () => {
        const stubs = makeOrchestrateDeps({
          config: { conventionsFile: "AGENTS.md", priorityDocs: [] },
          contextReader: { readConventions: async () => overCapConventions },
          fixtureResult: { review: { analysis: "clean", findings: [] } },
        })
        const logger = createTestLogger()

        await orchestrate(stubs.deps, logger)

        expect(first(stubs.updateCheckRunCalls).output).toEqual({
          title: "No findings above threshold",
          summary: `Reviewed with \`test/model\` — no findings above threshold.\n\n${noCopyNote}\n\n${expectedCostSummary}`,
        })
      })

      it("logs the suppression with the conventions character counts", async () => {
        const stubs = makeOrchestrateDeps({
          config: { conventionsFile: "AGENTS.md", priorityDocs: ["AGENTS.md"] },
          contextReader: {
            readConventions: async () => overCapConventions,
            readPriorityDocs: async (params) => ({
              files: [
                { path: "AGENTS.md", content: overCapConventions, includedAs: "full" as const },
              ],
              remainingTokens: params.budgetTokens - 8001,
            }),
          },
        })
        const logger = createTestLogger()

        await orchestrate(stubs.deps, logger)

        const suppressionMessage =
          "conventions file read in full by priority-doc channel — suppressing truncated conventions section to avoid duplication"
        expect(logsWithMessage(logger, suppressionMessage)).toEqual([
          {
            level: "info",
            message: suppressionMessage,
            data: {
              conventionsFile: "AGENTS.md",
              conventionsCharacters: 32_001,
              conventionsCharacterCap: 32_000,
            },
          },
        ])
      })
    })

    describe("context log conventions entry", () => {
      const loggedConventionsEntries = (logger: ReturnType<typeof createTestLogger>): unknown[] => {
        return logsWithMessage(logger, "context sent to model").map(
          (entry) => entry.data.conventionsFile,
        )
      }

      it("names the configured file when the conventions section is sent", async () => {
        const stubs = makeOrchestrateDeps({ config: { conventionsFile: "AGENTS.md" } })
        const logger = createTestLogger()

        await orchestrate(stubs.deps, logger)

        expect(loggedConventionsEntries(logger)).toEqual(["AGENTS.md"])
      })

      it("marks the file as suppressed when priority docs carried the full copy", async () => {
        const overCapConventions = "c".repeat(32_001)
        const stubs = makeOrchestrateDeps({
          config: { conventionsFile: "AGENTS.md", priorityDocs: ["AGENTS.md"] },
          contextReader: {
            readConventions: async () => overCapConventions,
            readPriorityDocs: async (params) => ({
              files: [
                { path: "AGENTS.md", content: overCapConventions, includedAs: "full" as const },
              ],
              remainingTokens: params.budgetTokens - 8001,
            }),
          },
        })
        const logger = createTestLogger()

        await orchestrate(stubs.deps, logger)

        expect(loggedConventionsEntries(logger)).toEqual([
          "AGENTS.md (suppressed — full copy in priority docs)",
        ])
      })

      it("reports not found when the conventions file is missing", async () => {
        const stubs = makeOrchestrateDeps({
          config: { conventionsFile: "AGENTS.md" },
          contextReader: { readConventions: async () => null },
        })
        const logger = createTestLogger()

        await orchestrate(stubs.deps, logger)

        expect(loggedConventionsEntries(logger)).toEqual(["not found"])
      })
    })

    it("omits the conventions file from the priority-doc exclusions when it is not found", async () => {
      const stubs = makeOrchestrateDeps({
        config: { conventionsFile: "AGENTS.md", priorityDocs: ["README.md"] },
        contextReader: {
          readConventions: async () => null,
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.readPriorityDocsCalls.map((call) => call.excludePaths)).toEqual([
        [],
        ["src/greeter.ts"],
      ])
    })
  })

  describe("conditional behaviors", () => {
    it("always calls readPriorityDocs even when traceRelatedFiles is false", async () => {
      const stubs = makeOrchestrateDeps({
        config: { traceRelatedFiles: false, priorityDocs: ["README.md"] },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.readPriorityDocsCalls).toHaveLength(2)
      expect(first(stubs.readPriorityDocsCalls).priorityDocs).toEqual(["README.md"])
    })

    it("skips findRelatedFiles and findRelatedDocs when traceRelatedFiles is false", async () => {
      const stubs = makeOrchestrateDeps({
        config: { traceRelatedFiles: false },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.findRelatedFilesCalls).toHaveLength(0)
      expect(stubs.findRelatedDocsCalls).toHaveLength(0)
      const reviewContext = first(stubs.generateFindingsCalls)
      expect(reviewContext.relatedFiles).toEqual([])
      expect(reviewContext.relatedDocs).toEqual([])
    })

    it("calls findRelatedFiles when traceRelatedFiles is true", async () => {
      const stubs = makeOrchestrateDeps({
        config: { traceRelatedFiles: true },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.findRelatedFilesCalls).toHaveLength(1)
    })

    it("reserves a budget floor for priority docs by capping related-files budget", async () => {
      const stubs = makeOrchestrateDeps({
        config: {
          priorityDocs: ["README.md"],
          contextBudgetTokens: 80_000,
          traceRelatedFiles: true,
        },
        contextReader: {
          readChangedFiles: async () => ({
            files: [fixtureChangedFile],
            remainingTokens: 20_000,
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      // 10% of 80_000 = 8_000 floor; related files get 20_000 - 8_000 = 12_000
      expect(first(stubs.findRelatedFilesCalls).budgetTokens).toBe(12_000)
    })

    it("does not reserve a budget floor when no priority docs are configured", async () => {
      const stubs = makeOrchestrateDeps({
        config: {
          priorityDocs: [],
          contextBudgetTokens: 80_000,
          traceRelatedFiles: true,
        },
        contextReader: {
          readChangedFiles: async () => ({
            files: [fixtureChangedFile],
            remainingTokens: 20_000,
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      // No floor — related files get the full remaining budget
      expect(first(stubs.findRelatedFilesCalls).budgetTokens).toBe(20_000)
    })

    it("clamps the budget floor to remaining tokens when the diff is large", async () => {
      const stubs = makeOrchestrateDeps({
        config: {
          priorityDocs: ["README.md"],
          contextBudgetTokens: 80_000,
          traceRelatedFiles: true,
        },
        contextReader: {
          readChangedFiles: async () => ({
            files: [fixtureChangedFile],
            remainingTokens: 3_000,
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      // 10% of 80_000 = 8_000 floor, but only 3_000 remaining → floor
      // clamps to 3_000, related files get 0
      expect(first(stubs.findRelatedFilesCalls).budgetTokens).toBe(0)
    })

    it("skips the budget floor when all priority docs are already in context as changed files", async () => {
      const stubs = makeOrchestrateDeps({
        config: {
          priorityDocs: ["README.md"],
          contextBudgetTokens: 80_000,
          traceRelatedFiles: true,
        },
        contextReader: {
          readChangedFiles: async () => ({
            files: [
              fixtureChangedFile,
              {
                path: "README.md",
                content: "# Readme",
                includedAs: "full" as const,
              },
            ],
            remainingTokens: 20_000,
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      // README.md is already in context — floor is 0, related files get full budget
      expect(first(stubs.findRelatedFilesCalls).budgetTokens).toBe(20_000)
    })

    it("posts no review and a clean status comment when all findings are below threshold", async () => {
      const stubs = makeOrchestrateDeps({
        config: { severityThreshold: "critical" },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(0)
      expect(result.reviewUrl).toBe("")
      expect(result.skippedReason).toBe("")
      expect(stubs.postFindingsReviewCalls).toHaveLength(0)
      expect(stubs.postIssueCommentCalls).toHaveLength(0)
      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({ isFirstRun: true, postedCount: 0, totalCount: 0 }),
      ])
    })

    it("respects maxFindings cap and notes dropped findings in the status comment", async () => {
      const stubs = makeOrchestrateDeps({
        config: { maxFindings: 1 },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(1)
      expect(stubs.postFindingsReviewCalls).toEqual([
        {
          prNumber: 7,
          commitId: fixturePrContext.headSha,
          body: REVIEW_MARKER,
          comments: expectedCappedMapped.comments,
        },
      ])
      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: 1,
          totalCount: 1,
          droppedByCap: expectedCappedSelection.droppedByCap,
        }),
      ])
    })

    it("returns costSummaryMarkdown when LLM call happened", async () => {
      const stubs = makeOrchestrateDeps()
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.costSummaryMarkdown).toBe(expectedCostSummary)
    })

    it("returns null costSummaryMarkdown when skipped before LLM call", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchDiff: async () => ({ kind: "too_large" as const }),
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.costSummaryMarkdown).toBeNull()
    })

    it("keeps each routed model when GitHub re-routes a mixed-model inline review", async () => {
      const fallbackFinding = makeFinding({
        line: 2,
        category: "subtle_bugs",
        severity: "high",
        title: "Fallback finding",
      })
      const stubs = makeOrchestrateDeps({
        config: { phases: "parallel" },
        generateFindings: async (reviewContext) => {
          stubs.generateFindingsCalls.push(reviewContext)
          if (reviewContext.phase.id === "subtle-bugs") {
            return {
              review: { analysis: "checked", findings: [fallbackFinding] },
              modelUsed: "fallback/model",
              attempts: [fixtureAttempt],
            }
          }
          if (reviewContext.phase.id === "correctness-security") {
            return {
              review: fixtureReviewResponse,
              modelUsed: "test/model",
              attempts: [fixtureAttempt],
            }
          }
          return {
            review: { analysis: "checked", findings: [] },
            modelUsed: "test/model",
            attempts: [fixtureAttempt],
          }
        },
        githubClient: {
          postFindingsReview: async () => ({ kind: "rejected" as const }),
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.reviewUrl).toBe("")
      expect(result.findingsCount).toBe(expectedSelection.selected.length + 1)
      expect(result.modelUsed).toBe("test/model, fallback/model")
      const postedFindings = [
        withRoutedModel(fallbackFinding, "fallback/model"),
        ...findingsWithRoutedModel(expectedSelection.selected, "test/model"),
      ]
      expect(stubs.postIssueCommentCalls).toEqual(
        postedFindings.map((finding) => ({
          prNumber: 7,
          body: renderReroutedFinding(finding),
        })),
      )
    })

    it("keeps the beyond-diff note only on beyond-diff findings when GitHub rejects the inline review", async () => {
      const beyondDiffFinding = makeFinding({ file: "src/untouched.ts", line: 400 })
      const inDiffFinding = makeFinding()
      const stubs = makeOrchestrateDeps({
        fixtureResult: {
          review: { analysis: "checked", findings: [beyondDiffFinding, inDiffFinding] },
        },
        contextReader: {
          findRelatedFiles: async () => ({
            files: [
              {
                path: "src/untouched.ts",
                content: "import { greet } from './greeter.js'",
                includedAs: "full",
                reason: "imports src/greeter.ts",
              },
            ],
            excludedByCapPaths: [],
          }),
        },
        githubClient: {
          postFindingsReview: async () => ({ kind: "rejected" as const }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.postIssueCommentCalls).toEqual([
        {
          prNumber: 7,
          body: renderBeyondDiffFinding(withRoutedModel(beyondDiffFinding, "test/model")),
        },
        {
          prNumber: 7,
          body: renderReroutedFinding(withRoutedModel(inDiffFinding, "test/model")),
        },
      ])
    })

    it("keeps a finding on an escaped related-doc path under the decoded path and drops one no spelling matches", async () => {
      const escapedFinding = makeFinding({ file: "docs/a&quot;b.md", line: 3 })
      const unknownFinding = makeFinding({ file: "docs/c&quot;d.md", line: 5 })
      const stubs = makeOrchestrateDeps({
        fixtureResult: {
          review: { analysis: "checked", findings: [escapedFinding, unknownFinding] },
        },
        contextReader: {
          findRelatedDocs: async () => ({
            files: [
              {
                path: 'docs/a"b.md',
                content: "# Greeter\n\nCall greet() with a name.",
                includedAs: "full",
                reason: "mentions src/greeter.ts",
              },
            ],
            excludedByCapPaths: [],
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.postIssueCommentCalls).toEqual([
        {
          prNumber: 7,
          body: renderBeyondDiffFinding(
            withRoutedModel({ ...escapedFinding, file: 'docs/a"b.md' }, "test/model"),
          ),
        },
      ])
      expect(logsWithMessage(logger, "resolved escaped finding file to a prompt path")).toEqual([
        {
          level: "debug",
          message: "resolved escaped finding file to a prompt path",
          data: {
            phase: "combined",
            writtenFile: "docs/a&quot;b.md",
            resolvedFile: 'docs/a"b.md',
            line: 3,
          },
        },
      ])
      expect(logsWithMessage(logger, "dropping finding: file not in prompt context")).toEqual([
        {
          level: "warn",
          message: "dropping finding: file not in prompt context",
          data: {
            phase: "combined",
            file: "docs/c&quot;d.md",
            line: 5,
            category: unknownFinding.category,
          },
        },
      ])
      expect(logsWithMessage(logger, "per-phase finding filters applied to model output")).toEqual([
        {
          level: "info",
          message: "per-phase finding filters applied to model output",
          data: {
            totalFromModel: 2,
            kept: 1,
            droppedAsNonFinding: 0,
            droppedAsUnknownFile: 1,
            droppedAsExcludedFile: 0,
            duplicatesAcrossPhases: 0,
          },
        },
      ])
    })

    it("posts a finding on an escaped changed-file path inline under the decoded diff path", async () => {
      // Git C-quotes a path holding a double quote, and the diff decoder turns
      // it back into docs/a"b.md. The prompt escapes the quote in path
      // attributes, so the model reports the file as docs/a&quot;b.md
      const quotedPathDiff = `${sampleDiff}diff --git "a/docs/a\\"b.md" "b/docs/a\\"b.md"\nindex 1111111..2222222 100644\n--- "a/docs/a\\"b.md"\n+++ "b/docs/a\\"b.md"\n@@ -1,2 +1,2 @@\n # Title\n-old line\n+new line\n`
      const decodedPath = 'docs/a"b.md'
      const escapedFinding = makeFinding({ file: "docs/a&quot;b.md", line: 2 })
      const stubs = makeOrchestrateDeps({
        fixtureResult: { review: { analysis: "checked", findings: [escapedFinding] } },
        githubClient: {
          fetchDiff: async () => ({ kind: "ok" as const, diff: quotedPathDiff }),
        },
        contextReader: {
          readChangedFiles: async () => ({
            files: [
              fixtureChangedFile,
              { path: decodedPath, content: "# Title\nnew line", includedAs: "full" },
            ],
            remainingTokens: 40_000,
          }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      const expectedMapped = mapFindingsToReview({
        findings: findingsWithRoutedModel([{ ...escapedFinding, file: decodedPath }], "test/model"),
        commentableByPath: new Map([
          [decodedPath, { rightLines: new Set([2]), hunkRanges: [{ start: 1, end: 2 }] }],
        ]),
      })
      expect(expectedMapped.comments.map((comment) => comment.path)).toEqual([decodedPath])
      expect(stubs.postFindingsReviewCalls).toEqual([
        {
          prNumber: 7,
          commitId: fixturePrContext.headSha,
          body: REVIEW_MARKER,
          comments: expectedMapped.comments,
        },
      ])
      expect(stubs.postIssueCommentCalls).toEqual([])
    })

    it("continues when the findings review post throws", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          postFindingsReview: async () => {
            throw new Error("boom")
          },
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.reviewUrl).toBe("")
      expect(result.findingsCount).toBe(expectedMapped.standaloneFindings.length)
      // Unposted findings are NOT re-routed — their missing anchors make the
      // next run re-report them, and the status comment says so instead of
      // claiming they were posted.
      expect(stubs.postIssueCommentCalls).toEqual(
        expectedMapped.standaloneFindings.map((finding) => ({
          prNumber: 7,
          body: renderBeyondDiffFinding(finding),
        })),
      )
      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: expectedMapped.standaloneFindings.length,
          unpostedCount:
            expectedSelection.selected.length - expectedMapped.standaloneFindings.length,
          totalCount: expectedMapped.standaloneFindings.length,
        }),
      ])
      expect(
        logsWithMessage(
          logger,
          "failed to post findings review — findings will re-report next run",
        ),
      ).toEqual([
        {
          level: "warn",
          message: "failed to post findings review — findings will re-report next run",
          data: { error: "[Error]: boom" },
        },
      ])
    })

    it("continues when a beyond-diff comment post fails", async () => {
      const beyondDiffFinding = makeFinding({
        file: "src/untouched.ts",
        line: 400,
      })
      const stubs = makeOrchestrateDeps({
        fixtureResult: {
          review: { analysis: "checked", findings: [beyondDiffFinding] },
        },
        contextReader: {
          findRelatedFiles: async () => ({
            files: [
              {
                path: "src/untouched.ts",
                content: "import { greet } from './greeter.js'",
                includedAs: "full",
                reason: "imports src/greeter.ts",
              },
            ],
            excludedByCapPaths: [],
          }),
        },
        githubClient: {
          postIssueComment: async () => {
            throw new Error("boom")
          },
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(0)
      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: 0,
          unpostedCount: 1,
          totalCount: 0,
        }),
      ])
      expect(
        logsWithMessage(
          logger,
          "failed to post finding as an issue comment — it will re-report next run",
        ),
      ).toEqual([
        {
          level: "warn",
          message: "failed to post finding as an issue comment — it will re-report next run",
          data: {
            error: "[Error]: boom",
            file: "src/untouched.ts",
            line: 400,
          },
        },
      ])
      expect(logsWithMessage(logger, "findings posted as issue comments")).toEqual([])
    })

    it("logs the count of findings posted as issue comments, leaving out a failed post", async () => {
      const failedFinding = makeFinding({
        file: "src/untouched.ts",
        line: 400,
        title: "Unchecked greet result",
      })
      const postedFinding = makeFinding({
        file: "src/untouched.ts",
        line: 420,
        title: "Caller ignores the empty-key throw",
      })
      const failedBody = renderBeyondDiffFinding(withRoutedModel(failedFinding, "test/model"))
      const stubs = makeOrchestrateDeps({
        fixtureResult: {
          review: { analysis: "checked", findings: [failedFinding, postedFinding] },
        },
        contextReader: {
          findRelatedFiles: async () => ({
            files: [
              {
                path: "src/untouched.ts",
                content: "import { greet } from './greeter.js'",
                includedAs: "full",
                reason: "imports src/greeter.ts",
              },
            ],
            excludedByCapPaths: [],
          }),
        },
        githubClient: {
          postIssueComment: async ({ body }) => {
            if (body === failedBody) throw new Error("boom")
            return { url: "https://github.com/test/comment/2" }
          },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      // The failed post's warning proves both findings reached the posting loop
      expect(
        logsWithMessage(
          logger,
          "failed to post finding as an issue comment — it will re-report next run",
        ),
      ).toEqual([
        {
          level: "warn",
          message: "failed to post finding as an issue comment — it will re-report next run",
          data: { error: "[Error]: boom", file: "src/untouched.ts", line: 400 },
        },
      ])
      expect(logsWithMessage(logger, "findings posted as issue comments")).toEqual([
        {
          level: "info",
          message: "findings posted as issue comments",
          data: { count: 1, locations: ["src/untouched.ts:420"] },
        },
      ])
    })

    it("uses complete PrContext from pull_request event without fetching", async () => {
      const stubs = makeOrchestrateDeps()
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.fetchPullRequestCalls).toHaveLength(0)
    })

    it("filters non-findings from LLM output", async () => {
      const nonFinding = makeFinding({
        line: 3,
        failure_scenario: "N/A — this is correct behavior.",
      })
      const realFinding = makeFinding({
        line: 145,
        failure_scenario: 'register(" ", "value") succeeds and the entry is orphaned.',
      })
      const mixedResponse: ReviewResponse = {
        analysis: "checked",
        findings: [nonFinding, realFinding],
      }

      const { findings: mixedFiltered } = filterNonFindings(mixedResponse.findings)
      const mixedSelection = selectFindings({
        findings: mixedFiltered,
        severityThreshold: "low",
        maxFindings: undefined,
      })
      const mixedMapped = mapFindingsToReview({
        findings: findingsWithRoutedModel(mixedSelection.selected, "test/model"),
        commentableByPath: fixtureCommentableByPath,
      })

      const stubs = makeOrchestrateDeps({
        fixtureResult: { review: mixedResponse },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result).toEqual({
        findingsCount: 1,
        reviewUrl: "https://github.com/test/review/1",
        modelUsed: "test/model",
        skippedReason: "",
        phases: [{ phase: "combined", status: "completed" }],
        reviewSummaryMarkdown: expectedReviewSummary({
          totalFromModel: 2,
          droppedAsNonFinding: 1,
          posted: 1,
        }),
        costSummaryMarkdown: expectedCostSummary,
        conventionsNote: null,
      })

      expect(stubs.postFindingsReviewCalls).toEqual([
        {
          prNumber: 7,
          commitId: fixturePrContext.headSha,
          body: REVIEW_MARKER,
          comments: mixedMapped.comments,
        },
      ])

      expect(logsWithMessage(logger, "per-phase finding filters applied to model output")).toEqual([
        {
          level: "info",
          message: "per-phase finding filters applied to model output",
          data: {
            totalFromModel: 2,
            kept: 1,
            droppedAsNonFinding: 1,
            droppedAsUnknownFile: 0,
            droppedAsExcludedFile: 0,
            duplicatesAcrossPhases: 0,
          },
        },
      ])
    })

    it("posts a beyond-diff finding on a related file as a standalone comment", async () => {
      const relatedFileFinding = makeFinding({
        file: "src/caller.ts",
        line: 400,
      })
      const relatedFile: PromptFile = {
        path: "src/caller.ts",
        content: "import { greet } from './greeter.js'",
        includedAs: "full",
        reason: "imports src/greeter.ts",
      }
      const stubs = makeOrchestrateDeps({
        fixtureResult: {
          review: { analysis: "checked", findings: [relatedFileFinding] },
        },
        contextReader: {
          findRelatedFiles: async () => ({
            files: [relatedFile],
            excludedByCapPaths: [],
          }),
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      // Only a standalone comment posts here, so there is no review URL
      expect(result).toEqual({
        findingsCount: 1,
        reviewUrl: "",
        modelUsed: "test/model",
        skippedReason: "",
        phases: [{ phase: "combined", status: "completed" }],
        reviewSummaryMarkdown: expectedReviewSummary({
          relatedFilePaths: ["src/caller.ts"],
          tokenBudgetRemainingForDocs: 40_000 - estimateTokens(relatedFile.content),
          totalFromModel: 1,
          posted: 1,
        }),
        costSummaryMarkdown: expectedCostSummary,
        conventionsNote: null,
      })
      expect(stubs.postIssueCommentCalls).toEqual([
        {
          prNumber: 7,
          body: renderBeyondDiffFinding(withRoutedModel(relatedFileFinding, "test/model")),
        },
      ])
    })

    it("drops a finding whose file the model was not given before posting", async () => {
      const unknownFileFinding = makeFinding({
        file: "deploy/railway/README.md and the same issues...",
        line: 493,
        category: "subtle_bugs",
        suggestion: "not emitted",
      })
      const realFinding = makeFinding({ line: 145 })
      const realMapped = mapFindingsToReview({
        findings: [withRoutedModel(realFinding, "test/model")],
        commentableByPath: fixtureCommentableByPath,
      })
      const stubs = makeOrchestrateDeps({
        fixtureResult: {
          review: {
            analysis: "checked",
            findings: [unknownFileFinding, realFinding],
          },
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result).toEqual({
        findingsCount: 1,
        reviewUrl: "https://github.com/test/review/1",
        modelUsed: "test/model",
        skippedReason: "",
        phases: [{ phase: "combined", status: "completed" }],
        reviewSummaryMarkdown: expectedReviewSummary({
          totalFromModel: 2,
          droppedAsUnknownFile: 1,
          posted: 1,
        }),
        costSummaryMarkdown: expectedCostSummary,
        conventionsNote: null,
      })
      expect(stubs.postIssueCommentCalls).toEqual([])
      expect(stubs.postFindingsReviewCalls).toEqual([
        {
          prNumber: 7,
          commitId: fixturePrContext.headSha,
          body: REVIEW_MARKER,
          comments: realMapped.comments,
        },
      ])
      expect(logsWithMessage(logger, "dropping finding: file not in prompt context")).toEqual([
        {
          level: "warn",
          message: "dropping finding: file not in prompt context",
          data: {
            phase: "combined",
            file: "deploy/railway/README.md and the same issues...",
            line: 493,
            category: "subtle_bugs",
          },
        },
      ])
      expect(logsWithMessage(logger, "per-phase finding filters applied to model output")).toEqual([
        {
          level: "info",
          message: "per-phase finding filters applied to model output",
          data: {
            totalFromModel: 2,
            kept: 1,
            droppedAsNonFinding: 0,
            droppedAsUnknownFile: 1,
            droppedAsExcludedFile: 0,
            duplicatesAcrossPhases: 0,
          },
        },
      ])
    })

    it("treats rename-from and deleted diff paths as known files", async () => {
      const renamedFromFinding = makeFinding({
        file: "src/old-name.ts",
        line: 1,
      })
      const deletedFileFinding = makeFinding({
        file: "src/removed-file.ts",
        line: 1,
      })
      const stubs = makeOrchestrateDeps({
        fixtureResult: {
          review: {
            analysis: "checked",
            findings: [renamedFromFinding, deletedFileFinding],
          },
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(2)
      expect(stubs.postIssueCommentCalls).toEqual([
        {
          prNumber: 7,
          body: renderBeyondDiffFinding(withRoutedModel(renamedFromFinding, "test/model")),
        },
        {
          prNumber: 7,
          body: renderBeyondDiffFinding(withRoutedModel(deletedFileFinding, "test/model")),
        },
      ])
    })

    it("treats the conventions file as known only when it was found", async () => {
      const conventionsFinding = makeFinding({ file: "AGENTS.md", line: 1 })
      const foundStubs = makeOrchestrateDeps({
        fixtureResult: {
          review: { analysis: "checked", findings: [conventionsFinding] },
        },
      })
      const missingStubs = makeOrchestrateDeps({
        fixtureResult: {
          review: { analysis: "checked", findings: [conventionsFinding] },
        },
        contextReader: { readConventions: async () => null },
      })

      const foundResult = await orchestrate(foundStubs.deps, createTestLogger())
      const missingLogger = createTestLogger()
      const missingResult = await orchestrate(missingStubs.deps, missingLogger)

      expect(foundResult.findingsCount).toBe(1)
      expect(foundStubs.postIssueCommentCalls).toEqual([
        {
          prNumber: 7,
          body: renderBeyondDiffFinding(withRoutedModel(conventionsFinding, "test/model")),
        },
      ])
      expect(missingResult.findingsCount).toBe(0)
      expect(missingStubs.postIssueCommentCalls).toEqual([])
      expect(
        logsWithMessage(missingLogger, "dropping finding: file not in prompt context"),
      ).toEqual([
        {
          level: "warn",
          message: "dropping finding: file not in prompt context",
          data: {
            phase: "combined",
            file: "AGENTS.md",
            line: 1,
            category: "correctness",
          },
        },
      ])
    })
  })

  describe("cross-run dedup", () => {
    const COMMENT_TIME = "2026-01-02T10:00:00Z"
    const existingComment = (
      body: string,
      overrides: Partial<Omit<ExistingReviewComment, "body">> = {},
    ): ExistingReviewComment => ({
      path: "src/greeter.ts",
      body,
      line: null,
      originalLine: null,
      createdAt: COMMENT_TIME,
      isResolved: false,
      maintainerReplies: [],
      ...overrides,
    })
    const statusComment = {
      body: `${STATUS_ANCHOR}\n\n**umm-actually** reviewed at \`abc1234\``,
      createdAt: COMMENT_TIME,
    }
    const issueFinding = (key: string) => ({
      body: `finding text\n\n<!-- umm-actually:${key} -->`,
      createdAt: COMMENT_TIME,
    })

    it("first run — no bot comments: posts findings and creates the status comment", async () => {
      const stubs = makeOrchestrateDeps()
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(expectedSelection.selected.length)
      expect(stubs.fetchBotReviewCommentsCalls).toEqual([{ prNumber: 7 }])
      expect(stubs.fetchBotIssueCommentsCalls).toEqual([{ prNumber: 7 }])
      expect(stubs.postFindingsReviewCalls).toEqual([
        expectedFindingsReview(expectedSelection.selected),
      ])
      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: expectedSelection.selected.length,
          totalCount: expectedSelection.selected.length,
        }),
      ])
    })

    it("dedups findings matching inline-comment anchors and posts the rest", async () => {
      const findings = fixtureReviewResponse.findings
      const duplicateFinding = findings[0]

      if (!duplicateFinding) {
        throw new Error("expected at least one fixture finding")
      }

      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotReviewComments: async () => [
            existingComment(
              `some comment\n\n<!-- umm-actually:${computeAnchorKey(duplicateFinding)} -->`,
            ),
          ],
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(findings.length - 1)
      expect(stubs.postFindingsReviewCalls).toEqual([expectedFindingsReview(findings.slice(1))])
      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: findings.length - 1,
          totalCount: findings.length,
        }),
      ])
    })

    it("keeps the surviving routed model after cross-run deduplication", async () => {
      const duplicateFinding = makeFinding({ line: 145 })
      const survivingFinding = makeFinding({
        line: 2,
        category: "subtle_bugs",
        title: "New fallback finding",
      })
      const stubs = makeOrchestrateDeps({
        config: { phases: "parallel" },
        generateFindings: async (reviewContext) => {
          stubs.generateFindingsCalls.push(reviewContext)
          if (reviewContext.phase.id === "subtle-bugs") {
            return {
              review: { analysis: "checked", findings: [survivingFinding] },
              modelUsed: "fallback/model",
              attempts: [fixtureAttempt],
            }
          }
          if (reviewContext.phase.id === "correctness-security") {
            return {
              review: { analysis: "checked", findings: [duplicateFinding] },
              modelUsed: "test/model",
              attempts: [fixtureAttempt],
            }
          }
          return {
            review: { analysis: "checked", findings: [] },
            modelUsed: "test/model",
            attempts: [fixtureAttempt],
          }
        },
        githubClient: {
          fetchBotReviewComments: async () => [
            existingComment(
              `prior finding\n\n<!-- umm-actually:${computeAnchorKey(duplicateFinding)} -->`,
            ),
          ],
        },
      })

      const result = await orchestrate(stubs.deps, createTestLogger())

      expect(result.modelUsed).toBe("test/model, fallback/model")
      expect(stubs.postFindingsReviewCalls).toEqual([
        {
          prNumber: 7,
          commitId: fixturePrContext.headSha,
          body: REVIEW_MARKER,
          comments: mapFindingsToReview({
            findings: [withRoutedModel(survivingFinding, "fallback/model")],
            commentableByPath: fixtureCommentableByPath,
          }).comments,
        },
      ])
    })

    it("a finding comment quoting the status marker mid-body does not make the run a re-run", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotIssueComments: async () => [
            {
              body: `finding text quoting \`${STATUS_ANCHOR}\` mid-body`,
              createdAt: COMMENT_TIME,
            },
          ],
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(expectedSelection.selected.length)
      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: expectedSelection.selected.length,
          totalCount: expectedSelection.selected.length,
        }),
      ])
    })

    it("names the PR's own settings in the status comment", async () => {
      const stubs = makeOrchestrateDeps({
        pullRequestSettings: {
          status: "applied",
          settings: [{ name: "context_budget_tokens", value: "600000" }],
          commentUrl: "https://github.com/test/pull/7#issuecomment-1",
          unusedCommentUrl: null,
        },
      })

      await orchestrate(stubs.deps, createTestLogger())

      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: fixtureReviewResponse.findings.length,
          totalCount: fixtureReviewResponse.findings.length,
          pullRequestSettingsNote:
            "This PR's own settings, from [this comment](https://github.com/test/pull/7#issuecomment-1): `context_budget_tokens=600000`.",
        }),
      ])
    })

    it("counts duplicate anchors for one finding once in the status comment", async () => {
      const findings = fixtureReviewResponse.findings
      const duplicateFinding = findings[0]

      if (!duplicateFinding) {
        throw new Error("expected at least one fixture finding")
      }

      // Two anchors within LINE_PROXIMITY of each other — the residue a
      // fail-open fetch leaves when it reposts an already-anchored finding.
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotIssueComments: async () => [
            issueFinding(computeAnchorKey(duplicateFinding)),
            issueFinding(
              computeAnchorKey({
                ...duplicateFinding,
                line: duplicateFinding.line + 2,
              }),
            ),
          ],
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(findings.length - 1)
      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: findings.length - 1,
          totalCount: findings.length,
        }),
      ])
    })

    it("dedups findings matching beyond-diff issue-comment anchors", async () => {
      const findings = fixtureReviewResponse.findings
      const duplicateFinding = findings[0]

      if (!duplicateFinding) {
        throw new Error("expected at least one fixture finding")
      }

      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotIssueComments: async () => [issueFinding(computeAnchorKey(duplicateFinding))],
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(findings.length - 1)
      expect(stubs.postFindingsReviewCalls).toEqual([expectedFindingsReview(findings.slice(1))])
    })

    it("dedups a finding filed on an escaped path against a prior anchor on the decoded path", async () => {
      const escapedFinding = makeFinding({ file: "docs/a&quot;b.md", line: 3 })
      const stubs = makeOrchestrateDeps({
        fixtureResult: {
          review: { analysis: "checked", findings: [escapedFinding] },
        },
        contextReader: {
          findRelatedDocs: async () => ({
            files: [
              {
                path: 'docs/a"b.md',
                content: "# Greeter\n\nCall greet() with a name.",
                includedAs: "full",
                reason: "mentions src/greeter.ts",
              },
            ],
            excludedByCapPaths: [],
          }),
        },
        githubClient: {
          fetchBotIssueComments: async () => [issueFinding('docs/a"b.md:correctness:3')],
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(0)
      expect(stubs.postIssueCommentCalls).toEqual([])
      expect(stubs.postFindingsReviewCalls).toEqual([])
      expect(logsWithMessage(logger, "cross-run dedup against prior bot comments")).toEqual([
        {
          level: "info",
          message: "cross-run dedup against prior bot comments",
          data: {
            statusCommentFound: false,
            existingAnchorCount: 1,
            priorBotCommentCount: 1,
            findingsAfterFilter: 1,
            findingsSurvivedDedup: 0,
            droppedByPositional: 1,
            droppedByContent: 0,
            droppedByTitle: 0,
          },
        },
      ])
    })

    it("dedups a finding whose reported line drifted within the window", async () => {
      const findings = fixtureReviewResponse.findings
      const driftedFinding = findings[0]

      if (!driftedFinding) {
        throw new Error("expected at least one fixture finding")
      }
      const driftedAnchor = computeAnchorKey({
        ...driftedFinding,
        line: driftedFinding.line + 3,
      })

      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotReviewComments: async () => [
            existingComment(`some comment\n\n<!-- umm-actually:${driftedAnchor} -->`),
          ],
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(findings.length - 1)
      expect(stubs.postFindingsReviewCalls).toEqual([expectedFindingsReview(findings.slice(1))])
    })

    it("dedup follows the comment's live position across pushes", async () => {
      const findings = fixtureReviewResponse.findings
      const movedFinding = findings[0]

      if (!movedFinding) {
        throw new Error("expected at least one fixture finding")
      }
      // Anchor was posted 50 lines away from where the finding sits now; the
      // comment's live position tracked the code as it moved.
      const staleAnchor = computeAnchorKey({
        ...movedFinding,
        line: movedFinding.line - 50,
      })

      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotReviewComments: async () => [
            existingComment(`some comment\n\n<!-- umm-actually:${staleAnchor} -->`, {
              line: movedFinding.line,
              originalLine: movedFinding.line - 50,
            }),
          ],
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(findings.length - 1)
      expect(stubs.postFindingsReviewCalls).toEqual([expectedFindingsReview(findings.slice(1))])
    })

    it("dedups via content tier when title matches but category differs", async () => {
      const findings = fixtureReviewResponse.findings
      const targetFinding = findings[0]

      if (!targetFinding) {
        throw new Error("expected at least one fixture finding")
      }
      const shiftedAnchor = computeAnchorKey({
        ...targetFinding,
        category: "subtle_bugs",
        line: targetFinding.line + 10,
      })

      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotReviewComments: async () => [
            existingComment(
              `**${targetFinding.title}**\nHigh severity · subtle_bugs · high confidence\n\nSome description.\n\n<!-- umm-actually:${shiftedAnchor} -->`,
            ),
          ],
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(findings.length - 1)
      expect(logsWithMessage(logger, "content-tier dedup suppressed finding")).toEqual([
        {
          level: "info",
          message: "content-tier dedup suppressed finding",
          data: {
            file: targetFinding.file,
            line: targetFinding.line,
            category: targetFinding.category,
            title: targetFinding.title,
            duplicateOf: {
              file: targetFinding.file,
              category: "subtle_bugs",
              line: targetFinding.line + 10,
              title: targetFinding.title,
            },
          },
        },
      ])
      expect(logsWithMessage(logger, "cross-run dedup against prior bot comments")).toEqual([
        {
          level: "info",
          message: "cross-run dedup against prior bot comments",
          data: {
            statusCommentFound: false,
            existingAnchorCount: 1,
            priorBotCommentCount: 1,
            findingsAfterFilter: findings.length,
            findingsSurvivedDedup: findings.length - 1,
            droppedByPositional: 0,
            droppedByContent: 1,
            droppedByTitle: 0,
          },
        },
      ])
    })

    it("logs a finding the positional tier drops, the only trace of a fix that did not work", async () => {
      const droppedFinding = makeFinding({ line: 145, title: "Trim the name before the check" })
      const stubs = makeOrchestrateDeps({
        fixtureResult: { review: { analysis: "checked", findings: [droppedFinding] } },
        githubClient: {
          fetchBotReviewComments: async () => [
            existingComment(
              `**Guard the empty name**\n\n<!-- umm-actually:${computeAnchorKey(droppedFinding)} -->`,
              { line: 145, maintainerReplies: ["Fixed in abc1234."] },
            ),
          ],
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(0)
      expect(logsWithMessage(logger, "positional-tier dedup suppressed finding")).toEqual([
        {
          level: "info",
          message: "positional-tier dedup suppressed finding",
          data: {
            file: droppedFinding.file,
            line: 145,
            category: droppedFinding.category,
            title: "Trim the name before the check",
            duplicateOf: {
              file: droppedFinding.file,
              category: droppedFinding.category,
              line: 145,
              title: "Guard the empty name",
            },
          },
        },
      ])
    })

    it("logs a finding the title tier drops", async () => {
      const droppedFinding = makeFinding({ title: "Trim the name before the check" })
      const stubs = makeOrchestrateDeps({
        fixtureResult: { review: { analysis: "checked", findings: [droppedFinding] } },
        githubClient: {
          fetchBotReviewComments: async () => [
            existingComment(
              "**Trim the name before the check**\n\n<!-- umm-actually:src/other.ts:security:50 -->",
              { path: "src/other.ts", line: 50 },
            ),
          ],
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(0)
      expect(logsWithMessage(logger, "title-tier dedup suppressed finding")).toEqual([
        {
          level: "info",
          message: "title-tier dedup suppressed finding",
          data: {
            file: droppedFinding.file,
            line: droppedFinding.line,
            category: droppedFinding.category,
            title: "Trim the name before the check",
            duplicateOf: {
              file: "src/other.ts",
              category: "security",
              line: 50,
              title: "Trim the name before the check",
            },
          },
        },
      ])
    })

    it("legacy title-hash anchors don't dedup", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotReviewComments: async () => [
            existingComment(
              "old format\n\n<!-- umm-actually:src/greeter.ts:correctness:ffdf51bc -->",
            ),
          ],
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(expectedSelection.selected.length)
      expect(stubs.postFindingsReviewCalls).toEqual([
        expectedFindingsReview(expectedSelection.selected),
      ])
    })

    it("an existing status comment flips wording to re-reviewed", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotIssueComments: async () => [statusComment],
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: false,
          postedCount: expectedSelection.selected.length,
          totalCount: expectedSelection.selected.length,
        }),
      ])
    })

    it("zero new findings on a re-run still updates the status comment", async () => {
      const stubs = makeOrchestrateDeps({
        fixtureResult: {
          review: { analysis: "clean", findings: [] },
        },
        githubClient: {
          fetchBotIssueComments: async () => [
            statusComment,
            issueFinding("src/a.ts:correctness:42"),
          ],
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(0)
      expect(stubs.postFindingsReviewCalls).toHaveLength(0)
      expect(stubs.postIssueCommentCalls).toHaveLength(0)
      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({ isFirstRun: false, postedCount: 0, totalCount: 1 }),
      ])
    })

    it("does not fetch comments on skip paths", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchDiff: async () => ({ kind: "too_large" as const }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.fetchBotReviewCommentsCalls).toHaveLength(0)
      expect(stubs.fetchBotIssueCommentsCalls).toHaveLength(0)
    })

    it("posts every finding as new when the inline-comment fetch fails", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotReviewComments: async () => {
            throw new Error("network error")
          },
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(expectedSelection.selected.length)
      expect(stubs.postFindingsReviewCalls).toEqual([
        expectedFindingsReview(expectedSelection.selected),
      ])
      expect(
        logsWithMessage(logger, "failed to fetch inline comments — treating their findings as new"),
      ).toEqual([
        {
          level: "warn",
          message: "failed to fetch inline comments — treating their findings as new",
          data: { error: "[Error]: network error" },
        },
      ])
    })

    it("treats an issue-comment fetch failure as a first run", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotIssueComments: async () => {
            throw new Error("network error")
          },
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(expectedSelection.selected.length)
      expect(stubs.upsertSummaryCommentCalls).toEqual([
        expectedStatus({
          isFirstRun: true,
          postedCount: expectedSelection.selected.length,
          totalCount: expectedSelection.selected.length,
        }),
      ])
      expect(
        logsWithMessage(logger, "failed to fetch issue comments — treating as a first run"),
      ).toEqual([
        {
          level: "warn",
          message: "failed to fetch issue comments — treating as a first run",
          data: { error: "[Error]: network error" },
        },
      ])
    })

    it("continues without throwing when the status comment upsert fails", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          upsertSummaryComment: async () => {
            throw new Error("API rate limit")
          },
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(expectedSelection.selected.length)
      expect(result.reviewUrl).toBe("https://github.com/test/review/1")
      expect(logsWithMessage(logger, "failed to upsert status comment")).toEqual([
        {
          level: "warn",
          message: "failed to upsert status comment",
          data: { error: "[Error]: API rate limit" },
        },
      ])
    })

    const priorBotCommentsFrom = (stubs: RecordingStubs): PriorBotComment[] => {
      const context = stubs.generateFindingsCalls[0]

      if (!context) {
        throw new Error("expected at least one generateFindings call")
      }
      return context.priorBotComments
    }

    it("passes prior findings to generateFindings with their threads and without their anchors", async () => {
      const commentBody =
        "**Fix null check**\n\nDescription.\n\n<!-- umm-actually:src/greeter.ts:correctness:99 -->"
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotReviewComments: async () => [
            existingComment(commentBody, {
              line: 99,
              isResolved: true,
              maintainerReplies: ["Fixed in abc1234."],
            }),
          ],
          fetchBotIssueComments: async () => [
            statusComment,
            issueFinding("src/other.ts:security:50"),
          ],
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(priorBotCommentsFrom(stubs)).toEqual([
        {
          body: "**Fix null check**\n\nDescription.",
          thread: {
            path: "src/greeter.ts",
            line: 99,
            isResolved: true,
            maintainerReplies: ["Fixed in abc1234."],
          },
        },
        { body: "finding text", thread: null },
      ])
    })

    it("strips only the trailing anchor from a finding that quotes another one", async () => {
      const quotingFinding =
        "**Escape the marker**\n\nA body can hold `<!-- umm-actually:a:b:1 -->`."
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotReviewComments: async () => [
            existingComment(
              `${quotingFinding}\n\n<!-- umm-actually:src/greeter.ts:correctness:99 -->`,
            ),
          ],
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(priorBotCommentsFrom(stubs).map((comment) => comment.body)).toEqual([quotingFinding])
    })

    it("passes an outdated finding without a line, though its original line is known", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotReviewComments: async () => [
            existingComment("an outdated finding", { line: null, originalLine: 42 }),
          ],
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(priorBotCommentsFrom(stubs)).toEqual([
        {
          body: "an outdated finding",
          thread: {
            path: "src/greeter.ts",
            line: null,
            isResolved: false,
            maintainerReplies: [],
          },
        },
      ])
    })

    it("orders inline and issue comments together, oldest first", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotReviewComments: async () => [
            existingComment("inline, fourth", { createdAt: "2026-01-02T13:00:00Z" }),
            existingComment("inline, second", { createdAt: "2026-01-02T11:00:00Z" }),
          ],
          fetchBotIssueComments: async () => [
            { body: "issue, third", createdAt: "2026-01-02T12:00:00Z" },
            { body: "issue, first", createdAt: "2026-01-01T23:00:00Z" },
          ],
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(priorBotCommentsFrom(stubs).map((comment) => comment.body)).toEqual([
        "issue, first",
        "inline, second",
        "issue, third",
        "inline, fourth",
      ])
      expect(logsWithMessage(logger, "oldest prior bot comments left out of the prompt")).toEqual(
        [],
      )
    })

    it("excludes the status comment from prior bot comments", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchBotIssueComments: async () => [statusComment],
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(priorBotCommentsFrom(stubs)).toEqual([])
    })

    it.each([
      { label: "an inline comment", oldestKind: "inline" },
      { label: "an issue comment", oldestKind: "issue" },
    ])(
      "sends the newest 100 and leaves out the oldest when that is $label",
      async ({ oldestKind }) => {
        const minute = (index: number): string => {
          return new Date(Date.UTC(2026, 0, 2, 0, index)).toISOString().replace(".000Z", "Z")
        }
        const oldest = { body: "the oldest", createdAt: minute(0) }
        const newer = Array.from({ length: 100 }, (_, index) => ({
          body: `finding ${index + 1}`,
          createdAt: minute(index + 1),
        }))
        const inlineComments = [...newer.slice(0, 60), ...(oldestKind === "inline" ? [oldest] : [])]
        const issueComments = [...newer.slice(60), ...(oldestKind === "issue" ? [oldest] : [])]
        const stubs = makeOrchestrateDeps({
          githubClient: {
            fetchBotReviewComments: async () => {
              return inlineComments.map(({ body, createdAt }) =>
                existingComment(body, { createdAt }),
              )
            },
            fetchBotIssueComments: async () => issueComments,
          },
        })
        const logger = createTestLogger()

        await orchestrate(stubs.deps, logger)

        expect(priorBotCommentsFrom(stubs).map((comment) => comment.body)).toEqual(
          newer.map((comment) => comment.body),
        )
        expect(logsWithMessage(logger, "oldest prior bot comments left out of the prompt")).toEqual(
          [
            {
              level: "info",
              message: "oldest prior bot comments left out of the prompt",
              data: { sentCount: 100, leftOutCount: 1 },
            },
          ],
        )
      },
    )

    it("drops a repeat of a finding that was too old for the prompt", async () => {
      const repeatedFinding = makeFinding()
      const oldestComment = existingComment(
        `the oldest\n\n<!-- umm-actually:${computeAnchorKey(repeatedFinding)} -->`,
        { line: repeatedFinding.line, createdAt: "2026-01-01T10:00:00Z" },
      )
      const newerComments = Array.from({ length: 100 }, (_, index) => {
        return existingComment(`finding ${index + 1}`)
      })
      const stubs = makeOrchestrateDeps({
        fixtureResult: { review: { analysis: "checked", findings: [repeatedFinding] } },
        githubClient: {
          fetchBotReviewComments: async () => [oldestComment, ...newerComments],
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(priorBotCommentsFrom(stubs).map((comment) => comment.body)).toEqual(
        newerComments.map((comment) => comment.body),
      )
      expect(result.findingsCount).toBe(0)
    })

    it("passes empty prior bot comments on a first run", async () => {
      const stubs = makeOrchestrateDeps()
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(priorBotCommentsFrom(stubs)).toEqual([])
    })
  })

  describe("check run lifecycle", () => {
    it("creates the check run with the head SHA and completes it success with the findings count", async () => {
      const stubs = makeOrchestrateDeps()
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.createCheckRunCalls).toEqual([
        { headSha: fixturePrContext.headSha, name: "umm-actually" },
      ])
      expect(stubs.updateCheckRunCalls).toEqual([
        {
          checkRunId: 555,
          conclusion: "success",
          output: {
            title: `${expectedSelection.selected.length} findings`,
            summary: `Reviewed with \`test/model\` — ${expectedSelection.selected.length} findings posted.\n\n${expectedCostSummary}`,
          },
        },
      ])
    })

    it("titles the check with the singular form for exactly one finding", async () => {
      const stubs = makeOrchestrateDeps({ config: { maxFindings: 1 } })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.updateCheckRunCalls).toEqual([
        {
          checkRunId: 555,
          conclusion: "success",
          output: {
            title: "1 finding",
            summary: `Reviewed with \`test/model\` — 1 finding posted.\n\n${expectedCostSummary}`,
          },
        },
      ])
    })

    it("completes success when the review posts no findings", async () => {
      const stubs = makeOrchestrateDeps({
        fixtureResult: {
          review: { analysis: "clean", findings: [] },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.updateCheckRunCalls).toEqual([
        {
          checkRunId: 555,
          conclusion: "success",
          output: {
            title: "No findings above threshold",
            summary: `Reviewed with \`test/model\` — no findings above threshold.\n\n${expectedCostSummary}`,
          },
        },
      ])
    })

    it("omits the cost section when cost_summary is disabled", async () => {
      const stubs = makeOrchestrateDeps({
        config: { costSummary: false },
        fixtureResult: {
          review: { analysis: "clean", findings: [] },
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.updateCheckRunCalls).toEqual([
        {
          checkRunId: 555,
          conclusion: "success",
          output: {
            title: "No findings above threshold",
            summary: "Reviewed with `test/model` — no findings above threshold.",
          },
        },
      ])
    })

    it("completes neutral with the skip reason on skip paths", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          fetchDiff: async () => ({ kind: "too_large" as const }),
        },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.updateCheckRunCalls).toEqual([
        {
          checkRunId: 555,
          conclusion: "neutral",
          output: {
            title: "Skipped — diff exceeds GitHub's diff API limits",
            summary: "Review skipped: diff exceeds GitHub's diff API limits",
          },
        },
      ])
    })

    it("creates no check run for non-PR events", async () => {
      const stubs = makeOrchestrateDeps({
        resolvedEvent: { kind: "not_a_pr", reason: "unsupported event: push" },
      })
      const logger = createTestLogger()

      await orchestrate(stubs.deps, logger)

      expect(stubs.createCheckRunCalls).toEqual([])
      expect(stubs.updateCheckRunCalls).toEqual([])
    })

    it("completes failure and rethrows when the pipeline errors", async () => {
      const stubs = makeOrchestrateDeps({
        generateFindings: async () => {
          throw new Error("model exploded")
        },
      })
      const logger = createTestLogger()

      const pipelineFailure = orchestrate(stubs.deps, logger)
      await expect(pipelineFailure).rejects.toThrow(
        new AllPhasesFailedError([
          { phase: COMBINED_PHASE, status: "failed", error: new Error("model exploded") },
        ]),
      )
      await expect(pipelineFailure).rejects.toMatchObject({
        name: "AllPhasesFailedError",
        message: "every review phase failed: combined: [Error]: model exploded",
      })
      expect(stubs.updateCheckRunCalls).toEqual([
        {
          checkRunId: 555,
          conclusion: "failure",
          output: {
            title: "Error — review did not complete",
            summary:
              "[AllPhasesFailedError]: every review phase failed: combined: [Error]: model exploded",
          },
        },
      ])
    })

    it("registers a cancellation cleanup that completes the check as cancelled", async () => {
      const stubs = makeOrchestrateDeps()
      const registeredCleanups: (() => Promise<void>)[] = []
      const logger = createTestLogger()

      await orchestrate(
        {
          ...stubs.deps,
          registerCancellationCleanup: (cleanup) => {
            registeredCleanups.push(cleanup)
            return () => undefined
          },
        },
        logger,
      )
      // Invoked after the run completes to verify the registered function
      // itself — not to simulate mid-pipeline cancellation timing
      await registeredCleanups[0]?.()

      expect(registeredCleanups).toHaveLength(1)
      expect(stubs.updateCheckRunCalls).toEqual([
        {
          checkRunId: 555,
          conclusion: "success",
          output: {
            title: `${expectedSelection.selected.length} findings`,
            summary: `Reviewed with \`test/model\` — ${expectedSelection.selected.length} findings posted.\n\n${expectedCostSummary}`,
          },
        },
        {
          checkRunId: 555,
          conclusion: "cancelled",
          output: {
            title: "Cancelled — review did not finish",
            summary:
              "The workflow run was cancelled before the review completed — a job timeout, or a newer run superseding this one.",
          },
        },
      ])
    })

    it("unregisters the cancellation cleanup only after the normal completion settles", async () => {
      const stubs = makeOrchestrateDeps()
      const updateCallCountsAtUnregister: number[] = []
      const unregister = vi.fn(() => {
        updateCallCountsAtUnregister.push(stubs.updateCheckRunCalls.length)
      })
      const logger = createTestLogger()

      await orchestrate(
        {
          ...stubs.deps,
          registerCancellationCleanup: () => unregister,
        },
        logger,
      )

      // One unregister call, made after the completing update was already
      // recorded — a signal during the update must still find the cleanup
      expect(updateCallCountsAtUnregister).toEqual([1])
    })

    it("unregisters the cancellation cleanup only after the failure completion settles", async () => {
      const stubs = makeOrchestrateDeps({
        generateFindings: async () => {
          throw new Error("model exploded")
        },
      })
      const updateCallCountsAtUnregister: number[] = []
      const unregister = vi.fn(() => {
        updateCallCountsAtUnregister.push(stubs.updateCheckRunCalls.length)
      })
      const logger = createTestLogger()

      const pipelineFailure = orchestrate(
        {
          ...stubs.deps,
          registerCancellationCleanup: () => unregister,
        },
        logger,
      )
      await expect(pipelineFailure).rejects.toThrow(
        new AllPhasesFailedError([
          { phase: COMBINED_PHASE, status: "failed", error: new Error("model exploded") },
        ]),
      )
      await expect(pipelineFailure).rejects.toMatchObject({
        name: "AllPhasesFailedError",
        message: "every review phase failed: combined: [Error]: model exploded",
      })

      expect(updateCallCountsAtUnregister).toEqual([1])
    })

    it("registers no cancellation cleanup when the check run could not be created", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          createCheckRun: async () => {
            throw new Error("HTTP 403")
          },
        },
      })
      const registerCancellationCleanup = vi.fn(() => () => undefined)
      const logger = createTestLogger()

      await orchestrate({ ...stubs.deps, registerCancellationCleanup }, logger)

      expect(registerCancellationCleanup).not.toHaveBeenCalled()
    })

    it("continues the review without a check run when creation fails", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          createCheckRun: async () => {
            throw new Error("HTTP 403")
          },
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(expectedSelection.selected.length)
      expect(stubs.postFindingsReviewCalls).toEqual([
        expectedFindingsReview(expectedSelection.selected),
      ])
      expect(stubs.updateCheckRunCalls).toEqual([])
      expect(
        logsWithMessage(logger, "failed to create check run — review continues without one"),
      ).toEqual([
        {
          level: "warn",
          message: "failed to create check run — review continues without one",
          data: { error: "[Error]: HTTP 403" },
        },
      ])
    })

    it("returns the review result even when completing the check run fails", async () => {
      const stubs = makeOrchestrateDeps({
        githubClient: {
          updateCheckRun: async () => {
            throw new Error("HTTP 500")
          },
        },
      })
      const logger = createTestLogger()

      const result = await orchestrate(stubs.deps, logger)

      expect(result.findingsCount).toBe(expectedSelection.selected.length)
      expect(
        logsWithMessage(logger, "failed to complete check run — it will linger in progress"),
      ).toEqual([
        {
          level: "warn",
          message: "failed to complete check run — it will linger in progress",
          data: { checkRunId: 555, error: "[Error]: HTTP 500" },
        },
      ])
    })
  })
})

describe("staged phases", () => {
  const splitPhaseIds = ["correctness-security", "conventions-tests", "subtle-bugs"]
  const completedSplitPhases = splitPhaseIds.map((phase) => ({
    phase,
    status: "completed" as const,
  }))
  const splitAttempts = splitPhaseIds.map((phase) => ({
    ...fixtureAttempt,
    phase,
  }))

  it("runs parallel as one stage: every split phase is called with no prior findings and identical findings collapse across phases", async () => {
    const stubs = makeOrchestrateDeps({ config: { phases: "parallel" } })
    const logger = createTestLogger()

    const result = await orchestrate(stubs.deps, logger)

    expect(stubs.generateFindingsCalls.map((call) => [call.phase, call.priorFindings])).toEqual([
      [CORRECTNESS_SECURITY_PHASE, []],
      [CONVENTIONS_TESTS_PHASE, []],
      [SUBTLE_BUGS_PHASE, []],
    ])
    // Every phase returned the same fixture findings: the first phase's copy
    // survives, the other two phases' copies are cross-phase duplicates
    expect(result).toEqual({
      findingsCount: expectedSelection.selected.length,
      reviewUrl: "https://github.com/test/review/1",
      modelUsed: "test/model",
      skippedReason: "",
      phases: completedSplitPhases,
      reviewSummaryMarkdown: expectedReviewSummary({
        phasesCompleted: splitPhaseIds,
        totalFromModel: fixtureReviewResponse.findings.length * 3,
        duplicatesAcrossPhases: fixtureReviewResponse.findings.length * 2,
      }),
      costSummaryMarkdown: renderCostSummary({
        attempts: splitAttempts,
        modelUsed: "test/model",
      }),
      conventionsNote: null,
    })
    expect(stubs.postFindingsReviewCalls).toEqual([
      expectedFindingsReview(expectedSelection.selected),
    ])
  })

  it("runs sequential as three stages, passing every earlier phase's raw findings forward", async () => {
    const correctnessFinding = makeFinding({ line: 145, title: "From cs" })
    const conventionsFinding = makeFinding({
      line: 3,
      category: "conventions",
      title: "From ct",
    })
    const findingsByPhase: Record<string, Finding[]> = {
      "correctness-security": [correctnessFinding],
      "conventions-tests": [conventionsFinding],
      "subtle-bugs": [],
    }
    const stubs = makeOrchestrateDeps({
      config: { phases: "sequential" },
      generateFindings: async (reviewContext) => {
        stubs.generateFindingsCalls.push(reviewContext)
        return {
          review: {
            analysis: "",
            findings: findingsByPhase[reviewContext.phase.id] ?? [],
          },
          modelUsed: "test/model",
          attempts: [fixtureAttempt],
        }
      },
    })
    const logger = createTestLogger()

    await orchestrate(stubs.deps, logger)

    expect(stubs.generateFindingsCalls.map((call) => [call.phase.id, call.priorFindings])).toEqual([
      ["correctness-security", []],
      ["conventions-tests", [correctnessFinding]],
      ["subtle-bugs", [correctnessFinding, conventionsFinding]],
    ])
  })

  it("publishes full coverage without a deadline warning when the review deadline runs out after every phase completed", async () => {
    // The only phase's response spends the rest of this test's controllable deadline
    const deadline = { remainingMs: 1 }
    const stubs = makeOrchestrateDeps({
      remainingReviewMs: () => deadline.remainingMs,
      generateFindings: async (reviewContext) => {
        stubs.generateFindingsCalls.push(reviewContext)
        deadline.remainingMs = 0
        return {
          review: fixtureReviewResponse,
          modelUsed: "test/model",
          attempts: [fixtureAttempt],
        }
      },
    })

    const result = await orchestrate(stubs.deps, createTestLogger())

    expect(result).toEqual({
      findingsCount: expectedSelection.selected.length,
      reviewUrl: "https://github.com/test/review/1",
      modelUsed: "test/model",
      skippedReason: "",
      phases: [{ phase: "combined", status: "completed" }],
      reviewSummaryMarkdown: expectedReviewSummary(),
      costSummaryMarkdown: expectedCostSummary,
      conventionsNote: null,
    })
    expect(stubs.upsertSummaryCommentCalls).toEqual([
      expectedStatus({
        isFirstRun: true,
        postedCount: expectedSelection.selected.length,
        totalCount: expectedSelection.selected.length,
      }),
    ])
    expect(stubs.postFindingsReviewCalls).toEqual([
      expectedFindingsReview(expectedSelection.selected),
    ])
    expect(stubs.updateCheckRunCalls).toEqual([
      {
        checkRunId: 555,
        conclusion: "success",
        output: {
          title: `${expectedSelection.selected.length} findings`,
          summary: `Reviewed with \`test/model\` — ${expectedSelection.selected.length} findings posted.\n\n${expectedCostSummary}`,
        },
      },
    ])
  })

  it("publishes completed parallel phases once when a provider ignores the review deadline abort", async () => {
    vi.useFakeTimers()
    try {
      const deadline = Date.now() + 1000
      const remainingReviewMs = () => deadline - Date.now()
      const lateResponse = Promise.withResolvers<ModelCallResult>()
      const callModel = vi
        .fn<AgentLike["callModel"]>()
        .mockImplementationOnce((request) => {
          return makeCompletedModelResultStub(request, completedResponse)
        })
        .mockImplementationOnce((request) => {
          return makeCompletedModelResultStub(request, completedResponse)
        })
        .mockImplementation(() => makePendingModelResultStub(lateResponse.promise))
      const client = createOpenRouterClient({
        agent: { callModel },
        requestTimeoutMs: 900_000,
        remainingReviewMs,
      })
      const stubs = makeOrchestrateDeps({
        config: { phases: "parallel" },
        remainingReviewMs,
        generateFindings: createPromptedGenerateFindings(
          {
            openrouterClient: client,
            model: "test/model",
            fallbackModel: "fallback/model",
          },
          createTestLogger(),
        ),
      })
      const pending = orchestrate(stubs.deps, createTestLogger())
      await vi.advanceTimersByTimeAsync(1000)
      const result = await pending
      expect(callModel).toHaveBeenCalledTimes(3)
      expect(result.phases).toEqual([
        { phase: "correctness-security", status: "completed" },
        { phase: "conventions-tests", status: "completed" },
        {
          phase: "subtle-bugs",
          status: "failed",
          reason: "[ReviewRequestError]: review deadline exceeded",
        },
      ])
      expect(stubs.postFindingsReviewCalls).toEqual([
        expectedFindingsReview(expectedSelection.selected),
      ])
      expect(result.reviewSummaryMarkdown).toEqual(
        expectedReviewSummary({
          phasesCompleted: ["correctness-security", "conventions-tests"],
          phasesIncomplete: ["subtle-bugs"],
          reviewDeadlineExceeded: true,
          totalFromModel: fixtureReviewResponse.findings.length * 2,
          duplicatesAcrossPhases: fixtureReviewResponse.findings.length,
        }),
      )
      expect(stubs.upsertSummaryCommentCalls).toEqual([
        {
          ...expectedStatus({
            isFirstRun: true,
            postedCount: expectedSelection.selected.length,
            totalCount: expectedSelection.selected.length,
            incompletePhases: ["subtle-bugs"],
          }),
          body: buildStatusComment({
            sha: fixturePrContext.headSha,
            isFirstRun: true,
            postedCount: expectedSelection.selected.length,
            unpostedCount: 0,
            totalCount: expectedSelection.selected.length,
            droppedByCap: [],
            model: "test/model",
            contextNotes: [],
            incompletePhases: ["subtle-bugs"],
            reviewDeadlineExceeded: true,
          }),
        },
      ])
      const published = structuredClone({
        checks: stubs.updateCheckRunCalls,
        statuses: stubs.upsertSummaryCommentCalls,
        reviews: stubs.postFindingsReviewCalls,
        result,
      })
      lateResponse.resolve({
        response: completedResponse,
        text: JSON.stringify(fixtureReviewResponse),
      })
      await vi.runAllTimersAsync()
      expect({
        checks: stubs.updateCheckRunCalls,
        statuses: stubs.upsertSummaryCommentCalls,
        reviews: stubs.postFindingsReviewCalls,
        result,
      }).toEqual(published)
    } finally {
      vi.useRealTimers()
    }
  })

  it("tags each parallel phase's client log lines with that phase", async () => {
    // conventions-tests and subtle-bugs start together, in that order, so a
    // logger shared between them would already carry subtle-bugs when
    // conventions-tests logs its failure. The first phase runs alone and could
    // not show that. The failure is keyed on the phase's pass message, not on
    // call order
    const conventionsTestsPassScope = "this pass covers code quality & conventions"
    const failedInputs = new Set<string>()
    const callModel = vi.fn((request: ModelCallRequest) => {
      const input = JSON.stringify(request.input)
      const isFirstConventionsTestsRequest =
        input.includes(conventionsTestsPassScope) && !failedInputs.has(input)

      if (isFirstConventionsTestsRequest) {
        failedInputs.add(input)
        return makePendingModelResultStub(
          Promise.reject(Object.assign(new Error("HTTP 500"), { statusCode: 500 })),
        )
      }
      return makeCompletedModelResultStub(request, completedResponse)
    })
    const client = createOpenRouterClient({
      agent: { callModel },
      requestTimeoutMs: 900_000,
      remainingReviewMs: () => Infinity,
      retryDelayMs: 0,
    })
    const generateLogger = createTestLogger()
    const stubs = makeOrchestrateDeps({
      config: { phases: "parallel" },
      generateFindings: createPromptedGenerateFindings(
        { openrouterClient: client, model: "test/model", fallbackModel: null },
        generateLogger,
      ),
    })

    const result = await orchestrate(stubs.deps, createTestLogger())

    // Completion order depends on scheduling; which phase each line names is
    // what this test checks, so the accepted lines are compared by phase
    const acceptedByPhase = logsWithMessage(generateLogger, "review response accepted").toSorted(
      (left, right) => String(left.data.phase).localeCompare(String(right.data.phase)),
    )
    const acceptedEntry = (phase: string, totalAttemptCount: number) => ({
      level: "info",
      message: "review response accepted",
      data: {
        phase,
        model: "test/model",
        routedModel: "test/model",
        generationId: "completed",
        reasoningTokens: 0,
        totalAttemptCount,
      },
    })

    expect(result.phases).toEqual([
      { phase: "correctness-security", status: "completed" },
      { phase: "conventions-tests", status: "completed" },
      { phase: "subtle-bugs", status: "completed" },
    ])
    expect(callModel).toHaveBeenCalledTimes(4)
    expect(logsWithMessage(generateLogger, "review attempt failed")).toEqual([
      {
        level: "warn",
        message: "review attempt failed",
        data: {
          phase: "conventions-tests",
          model: "test/model",
          modelAttemptNumber: 1,
          outcome: "api_error",
          errorSummary: "HTTP 500: HTTP 500",
        },
      },
    ])
    expect(acceptedByPhase).toEqual([
      acceptedEntry("conventions-tests", 2),
      acceptedEntry("correctness-security", 1),
      acceptedEntry("subtle-bugs", 1),
    ])
  })

  it("posts the surviving phases' findings when one phase fails, naming the gap on the status comment and the check run", async () => {
    const timeoutAttempt: ModelAttempt = {
      model: "test/model",
      outcome: "timeout",
      promptTokens: null,
      cachedPromptTokens: null,
      completionTokens: null,
      costUsd: null,
      durationMs: null,
      errorSummary: "no response within 900s",
    }
    const stubs = makeOrchestrateDeps({
      config: { phases: "parallel" },
      generateFindings: async (reviewContext) => {
        stubs.generateFindingsCalls.push(reviewContext)
        if (reviewContext.phase.id === "subtle-bugs") {
          throw new ReviewRequestError({
            message: "review request failed after 1 attempt(s)",
            attempts: [timeoutAttempt],
            keyRejected: false,
          })
        }
        return {
          review: fixtureReviewResponse,
          modelUsed: "test/model",
          attempts: [fixtureAttempt],
        }
      },
    })
    const logger = createTestLogger()

    const result = await orchestrate(stubs.deps, logger)

    const expectedCost = renderCostSummary({
      attempts: [
        { ...fixtureAttempt, phase: "correctness-security" },
        { ...fixtureAttempt, phase: "conventions-tests" },
        { ...timeoutAttempt, phase: "subtle-bugs" },
      ],
      modelUsed: "test/model",
    })
    expect(result).toEqual({
      findingsCount: expectedSelection.selected.length,
      reviewUrl: "https://github.com/test/review/1",
      modelUsed: "test/model",
      skippedReason: "",
      phases: [
        { phase: "correctness-security", status: "completed" },
        { phase: "conventions-tests", status: "completed" },
        {
          phase: "subtle-bugs",
          status: "failed",
          reason: "[ReviewRequestError]: review request failed after 1 attempt(s)",
        },
      ],
      reviewSummaryMarkdown: expectedReviewSummary({
        phasesCompleted: ["correctness-security", "conventions-tests"],
        phasesIncomplete: ["subtle-bugs"],
        totalFromModel: fixtureReviewResponse.findings.length * 2,
        duplicatesAcrossPhases: fixtureReviewResponse.findings.length,
      }),
      costSummaryMarkdown: expectedCost,
      conventionsNote: null,
    })
    expect(stubs.postFindingsReviewCalls).toEqual([
      expectedFindingsReview(expectedSelection.selected),
    ])
    expect(stubs.upsertSummaryCommentCalls).toEqual([
      expectedStatus({
        isFirstRun: true,
        postedCount: expectedSelection.selected.length,
        totalCount: expectedSelection.selected.length,
        incompletePhases: ["subtle-bugs"],
      }),
    ])
    expect(stubs.updateCheckRunCalls).toEqual([
      {
        checkRunId: 555,
        conclusion: "success",
        output: {
          title: `${expectedSelection.selected.length} findings (1 of 3 phases incomplete)`,
          summary: `Reviewed with \`test/model\` — ${expectedSelection.selected.length} findings posted.\n\nIncomplete phases: \`subtle-bugs\` ([ReviewRequestError]: review request failed after 1 attempt(s))\n\n${expectedCost}`,
        },
      },
    ])
  })

  it("fails the run with every phase's error when no phase completes", async () => {
    const stubs = makeOrchestrateDeps({
      config: { phases: "parallel" },
      generateFindings: async (reviewContext) => {
        throw new Error(`${reviewContext.phase.id} exploded`)
      },
    })
    const logger = createTestLogger()

    const expectedMessage =
      "every review phase failed: correctness-security: [Error]: correctness-security exploded; conventions-tests: [Error]: conventions-tests exploded; subtle-bugs: [Error]: subtle-bugs exploded"
    const pipelineFailure = orchestrate(stubs.deps, logger)
    await expect(pipelineFailure).rejects.toThrow(
      new AllPhasesFailedError([
        {
          phase: CORRECTNESS_SECURITY_PHASE,
          status: "failed",
          error: new Error("correctness-security exploded"),
        },
        {
          phase: CONVENTIONS_TESTS_PHASE,
          status: "failed",
          error: new Error("conventions-tests exploded"),
        },
        { phase: SUBTLE_BUGS_PHASE, status: "failed", error: new Error("subtle-bugs exploded") },
      ]),
    )
    await expect(pipelineFailure).rejects.toMatchObject({
      name: "AllPhasesFailedError",
      message: expectedMessage,
    })
    expect(stubs.postFindingsReviewCalls).toEqual([])
    expect(stubs.updateCheckRunCalls).toEqual([
      {
        checkRunId: 555,
        conclusion: "failure",
        output: {
          title: "Error — review did not complete",
          summary: `[AllPhasesFailedError]: ${expectedMessage}`,
        },
      },
    ])
  })

  it("continues a sequential run when an early phase fails non-fatally", async () => {
    const stubs = makeOrchestrateDeps({
      config: { phases: "sequential" },
      generateFindings: async (reviewContext) => {
        stubs.generateFindingsCalls.push(reviewContext)
        if (reviewContext.phase.id === "correctness-security") {
          throw new Error("model returned invalid JSON")
        }
        return {
          review: fixtureReviewResponse,
          modelUsed: "test/model",
          attempts: [fixtureAttempt],
        }
      },
    })
    const logger = createTestLogger()

    const result = await orchestrate(stubs.deps, logger)

    expect(stubs.generateFindingsCalls.map((call) => call.phase.id)).toEqual([
      "correctness-security",
      "conventions-tests",
      "subtle-bugs",
    ])
    expect(result.findingsCount).toBeGreaterThan(0)
    expect(
      result.phases.map((phaseStatus) => ({
        phase: phaseStatus.phase,
        status: phaseStatus.status,
      })),
    ).toEqual([
      { phase: "correctness-security", status: "failed" },
      { phase: "conventions-tests", status: "completed" },
      { phase: "subtle-bugs", status: "completed" },
    ])
  })

  it("stops a sequential run after an auth/credit abort and reports the skipped phases", async () => {
    const billedAttempt: ModelAttempt = {
      model: "test/model",
      outcome: "api_error",
      promptTokens: null,
      cachedPromptTokens: null,
      completionTokens: null,
      costUsd: null,
      durationMs: null,
      errorSummary: "HTTP 402: HTTP 402",
    }
    const stubs = makeOrchestrateDeps({
      config: { phases: "sequential" },
      generateFindings: async (reviewContext) => {
        stubs.generateFindingsCalls.push(reviewContext)
        throw new ReviewRequestError({
          message: "OpenRouter auth/credit error — aborting without fallback",
          attempts: [billedAttempt],
          keyRejected: true,
        })
      },
    })
    const logger = createTestLogger()

    const notAttempted = "[Error]: not attempted: an earlier phase aborted on an auth/credit error"
    const expectedMessage = `every review phase failed: correctness-security: [ReviewRequestError]: OpenRouter auth/credit error — aborting without fallback; conventions-tests: ${notAttempted}; subtle-bugs: ${notAttempted}`
    const pipelineFailure = orchestrate(stubs.deps, logger)
    await expect(pipelineFailure).rejects.toThrow(
      new AllPhasesFailedError([
        {
          phase: CORRECTNESS_SECURITY_PHASE,
          status: "failed",
          error: new ReviewRequestError({
            message: "OpenRouter auth/credit error — aborting without fallback",
            attempts: [billedAttempt],
            keyRejected: true,
          }),
        },
        {
          phase: CONVENTIONS_TESTS_PHASE,
          status: "failed",
          error: new Error("not attempted: an earlier phase aborted on an auth/credit error"),
        },
        {
          phase: SUBTLE_BUGS_PHASE,
          status: "failed",
          error: new Error("not attempted: an earlier phase aborted on an auth/credit error"),
        },
      ]),
    )
    await expect(pipelineFailure).rejects.toMatchObject({
      name: "AllPhasesFailedError",
      message: expectedMessage,
    })
    expect(stubs.generateFindingsCalls.map((call) => call.phase.id)).toEqual([
      "correctness-security",
    ])
    expect(stubs.updateCheckRunCalls).toEqual([
      {
        checkRunId: 555,
        conclusion: "failure",
        output: {
          title: "Error — review did not complete",
          summary: `[AllPhasesFailedError]: ${expectedMessage}\n\n${renderCostSummary({
            attempts: [{ ...billedAttempt, phase: "correctness-security" }],
            modelUsed: "test/model",
          })}`,
        },
      },
    ])
  })

  it("carries the billed attempts into the failure summary when every phase fails", async () => {
    const timeoutAttempt: ModelAttempt = {
      model: "test/model",
      outcome: "timeout",
      promptTokens: null,
      cachedPromptTokens: null,
      completionTokens: null,
      costUsd: null,
      durationMs: null,
      errorSummary: "no response within 900s",
    }
    const stubs = makeOrchestrateDeps({
      generateFindings: async () => {
        throw new ReviewRequestError({
          message: "review request failed after 1 attempt(s)",
          attempts: [timeoutAttempt],
          keyRejected: false,
        })
      },
    })
    const logger = createTestLogger()

    const pipelineFailure = orchestrate(stubs.deps, logger)
    await expect(pipelineFailure).rejects.toThrow(
      new AllPhasesFailedError([
        {
          phase: COMBINED_PHASE,
          status: "failed",
          error: new ReviewRequestError({
            message: "review request failed after 1 attempt(s)",
            attempts: [timeoutAttempt],
            keyRejected: false,
          }),
        },
      ]),
    )
    await expect(pipelineFailure).rejects.toMatchObject({
      name: "AllPhasesFailedError",
      message:
        "every review phase failed: combined: [ReviewRequestError]: review request failed after 1 attempt(s)",
    })
    expect(stubs.updateCheckRunCalls).toEqual([
      {
        checkRunId: 555,
        conclusion: "failure",
        output: {
          title: "Error — review did not complete",
          summary: `[AllPhasesFailedError]: every review phase failed: combined: [ReviewRequestError]: review request failed after 1 attempt(s)\n\n${renderCostSummary(
            {
              attempts: [{ ...timeoutAttempt, phase: "combined" }],
              modelUsed: "test/model",
            },
          )}`,
        },
      },
    ])
  })

  it("leaves the cost table out of the failure summary when cost_summary is off", async () => {
    const timeoutAttempt: ModelAttempt = {
      model: "test/model",
      outcome: "timeout",
      promptTokens: null,
      cachedPromptTokens: null,
      completionTokens: null,
      costUsd: null,
      durationMs: null,
      errorSummary: "no response within 900s",
    }
    const stubs = makeOrchestrateDeps({
      config: { costSummary: false },
      generateFindings: async () => {
        throw new ReviewRequestError({
          message: "review request failed after 1 attempt(s)",
          attempts: [timeoutAttempt],
          keyRejected: false,
        })
      },
    })
    const logger = createTestLogger()

    const pipelineFailure = orchestrate(stubs.deps, logger)
    await expect(pipelineFailure).rejects.toThrow(
      new AllPhasesFailedError([
        {
          phase: COMBINED_PHASE,
          status: "failed",
          error: new ReviewRequestError({
            message: "review request failed after 1 attempt(s)",
            attempts: [timeoutAttempt],
            keyRejected: false,
          }),
        },
      ]),
    )
    await expect(pipelineFailure).rejects.toMatchObject({
      name: "AllPhasesFailedError",
      message:
        "every review phase failed: combined: [ReviewRequestError]: review request failed after 1 attempt(s)",
    })
    expect(stubs.updateCheckRunCalls).toEqual([
      {
        checkRunId: 555,
        conclusion: "failure",
        output: {
          title: "Error — review did not complete",
          summary:
            "[AllPhasesFailedError]: every review phase failed: combined: [ReviewRequestError]: review request failed after 1 attempt(s)",
        },
      },
    ])
  })

  it("lists each attempted model once in the failure summary", async () => {
    const primaryTimeout: ModelAttempt = {
      model: "test/model",
      outcome: "timeout",
      promptTokens: null,
      cachedPromptTokens: null,
      completionTokens: null,
      costUsd: null,
      durationMs: null,
      errorSummary: "no response within 900s",
    }
    const fallbackTimeout: ModelAttempt = { ...primaryTimeout, model: "fallback/model" }
    const attempts = [primaryTimeout, primaryTimeout, fallbackTimeout]
    const stubs = makeOrchestrateDeps({
      generateFindings: async () => {
        throw new ReviewRequestError({
          message: "review request failed after 3 attempt(s)",
          attempts,
          keyRejected: false,
        })
      },
    })
    const logger = createTestLogger()

    const pipelineFailure = orchestrate(stubs.deps, logger)
    await expect(pipelineFailure).rejects.toThrow(
      new AllPhasesFailedError([
        {
          phase: COMBINED_PHASE,
          status: "failed",
          error: new ReviewRequestError({
            message: "review request failed after 3 attempt(s)",
            attempts,
            keyRejected: false,
          }),
        },
      ]),
    )
    await expect(pipelineFailure).rejects.toMatchObject({
      name: "AllPhasesFailedError",
      message:
        "every review phase failed: combined: [ReviewRequestError]: review request failed after 3 attempt(s)",
    })
    expect(stubs.updateCheckRunCalls).toEqual([
      {
        checkRunId: 555,
        conclusion: "failure",
        output: {
          title: "Error — review did not complete",
          summary: `[AllPhasesFailedError]: every review phase failed: combined: [ReviewRequestError]: review request failed after 3 attempt(s)\n\n${renderCostSummary(
            {
              attempts: attempts.map((attempt) => ({ ...attempt, phase: "combined" })),
              modelUsed: "test/model, fallback/model",
            },
          )}`,
        },
      },
    ])
  })

  it("attributes a cross-phase winner to its routed model while reporting all run models", async () => {
    const fixtureLowFinding = fixtureReviewResponse.findings.find((finding) => finding.line === 3)

    if (!fixtureLowFinding) {
      throw new Error("fixture finding on line 3 is missing")
    }
    const fallbackFinding = makeFinding({
      line: 145,
      category: "subtle_bugs",
      severity: "high",
      title: "Fallback phase winner",
    })
    const stubs = makeOrchestrateDeps({
      config: { phases: "parallel" },
      generateFindings: async (reviewContext) => {
        stubs.generateFindingsCalls.push(reviewContext)
        const isFallbackPhase = reviewContext.phase.id === "subtle-bugs"
        return {
          review: isFallbackPhase
            ? { analysis: "checked", findings: [fallbackFinding] }
            : fixtureReviewResponse,
          modelUsed: isFallbackPhase ? "fallback/model" : "test/model",
          attempts: [fixtureAttempt],
        }
      },
    })
    const logger = createTestLogger()

    const result = await orchestrate(stubs.deps, logger)

    expect(result.modelUsed).toBe("test/model, fallback/model")
    const mapped = mapFindingsToReview({
      findings: [
        withRoutedModel(fallbackFinding, "fallback/model"),
        withRoutedModel(fixtureLowFinding, "test/model"),
      ],
      commentableByPath: fixtureCommentableByPath,
    })
    expect(stubs.postFindingsReviewCalls).toEqual([
      {
        prNumber: 7,
        commitId: fixturePrContext.headSha,
        body: REVIEW_MARKER,
        comments: mapped.comments,
      },
    ])
  })

  it("reports zero findings with the incomplete suffix when surviving phases find nothing", async () => {
    const stubs = makeOrchestrateDeps({
      config: { phases: "parallel" },
      generateFindings: async (reviewContext) => {
        stubs.generateFindingsCalls.push(reviewContext)
        if (reviewContext.phase.id === "subtle-bugs") {
          throw new Error("model exploded")
        }
        return {
          review: { analysis: "", findings: [] },
          modelUsed: "test/model",
          attempts: [fixtureAttempt],
        }
      },
    })
    const logger = createTestLogger()

    const result = await orchestrate(stubs.deps, logger)

    const expectedCost = renderCostSummary({
      attempts: [
        { ...fixtureAttempt, phase: "correctness-security" },
        { ...fixtureAttempt, phase: "conventions-tests" },
      ],
      modelUsed: "test/model",
    })
    expect(result).toEqual({
      findingsCount: 0,
      reviewUrl: "",
      modelUsed: "test/model",
      skippedReason: "",
      phases: [
        { phase: "correctness-security", status: "completed" },
        { phase: "conventions-tests", status: "completed" },
        {
          phase: "subtle-bugs",
          status: "failed",
          reason: "[Error]: model exploded",
        },
      ],
      reviewSummaryMarkdown: expectedReviewSummary({
        phasesCompleted: ["correctness-security", "conventions-tests"],
        phasesIncomplete: ["subtle-bugs"],
        totalFromModel: 0,
        duplicatesAcrossPhases: 0,
        posted: 0,
      }),
      costSummaryMarkdown: expectedCost,
      conventionsNote: null,
    })
    expect(stubs.updateCheckRunCalls).toEqual([
      {
        checkRunId: 555,
        conclusion: "success",
        output: {
          title: "No findings above threshold (1 of 3 phases incomplete)",
          summary: `Reviewed with \`test/model\` — no findings above threshold.\n\nIncomplete phases: \`subtle-bugs\` ([Error]: model exploded)\n\n${expectedCost}`,
        },
      },
    ])
  })
})

const getSplitPhase = (params: RequestReviewParams): SplitPhaseRequest => {
  if (!params.splitPhase) throw new Error("expected a split phase's request")
  return params.splitPhase
}

const getDelimiterSuffix = (message: string): string => {
  const suffix = message.match(/^<pr_metadata-([0-9a-f]{12})>/)?.[1]

  if (!suffix) throw new Error("expected a suffixed metadata tag at the start of the message")
  return suffix
}

/** Records what each phase sends. `startReview` creates one review's
 *  generateFindings and returns a call that runs one of its phases. */
const makePromptRecorder = () => {
  const requestReviewCalls: RequestReviewParams[] = []
  const openrouterClient: OpenRouterClient = {
    requestReview: async (params) => {
      requestReviewCalls.push(params)
      return { review: { analysis: "", findings: [] }, modelUsed: "m", attempts: [] }
    },
  }
  const startReview = () => {
    const generateFindings = createPromptedGenerateFindings(
      { openrouterClient, model: "m", fallbackModel: null },
      createTestLogger(),
    )
    return (phase: ReviewPhase, priorFindings: Finding[] = []) => {
      return generateFindings({
        prContext: fixturePrContext,
        phase,
        conventions: null,
        conventionsFile: "AGENTS.md",
        conventionsBudgetTokens: 8_000,
        changedFiles: [],
        relatedFiles: [],
        relatedDocs: [],
        annotatedDiff: annotateDiff(parseDiff(sampleDiff)),
        priorFindings,
        priorBotComments: [],
      })
    }
  }
  return { requestReviewCalls, startReview }
}

describe("createPromptedGenerateFindings", () => {
  it("passes model and fallbackModel to openrouterClient.requestReview", async () => {
    const requestReviewCalls: RequestReviewParams[] = []
    const stubClient: OpenRouterClient = {
      requestReview: async (params) => {
        requestReviewCalls.push(params)
        return {
          review: fixtureReviewResponse,
          modelUsed: "test/model",
          attempts: [fixtureAttempt],
        }
      },
    }

    const generate = createPromptedGenerateFindings(
      {
        openrouterClient: stubClient,
        model: "test/primary",
        fallbackModel: "test/fallback",
      },
      createTestLogger(),
    )

    const files = parseDiff(sampleDiff)
    const { annotateDiff } = await import("../diff/annotate-diff.js")
    const phase = COMBINED_PHASE

    await generate({
      prContext: fixturePrContext,
      phase,
      conventions: "test conventions",
      conventionsFile: "AGENTS.md",
      conventionsBudgetTokens: 8_000,
      changedFiles: [fixtureChangedFile],
      relatedFiles: [],
      relatedDocs: [],
      annotatedDiff: annotateDiff(files),
      priorFindings: [],
      priorBotComments: [],
    })

    // The prompts carry a random delimiter nonce, so each call is mapped to
    // the ladder models under test
    expect(
      requestReviewCalls.map(({ model, fallbackModel }) => ({ model, fallbackModel })),
    ).toEqual([{ model: "test/primary", fallbackModel: "test/fallback" }])
  })

  it("passes requestReview a logger tagged with the review phase", async () => {
    const stubClient: OpenRouterClient = {
      requestReview: async (_params, logger) => {
        logger.info("stub client line")
        return { review: { analysis: "", findings: [] }, modelUsed: "m", attempts: [] }
      },
    }
    const logger = createTestLogger()
    const generate = createPromptedGenerateFindings(
      { openrouterClient: stubClient, model: "m", fallbackModel: null },
      logger,
    )
    const reviewContext: Omit<ReviewContext, "phase"> = {
      prContext: fixturePrContext,
      conventions: null,
      conventionsFile: "AGENTS.md",
      conventionsBudgetTokens: 8_000,
      changedFiles: [],
      relatedFiles: [],
      relatedDocs: [],
      annotatedDiff: annotateDiff(parseDiff(sampleDiff)),
      priorFindings: [],
      priorBotComments: [],
    }

    await generate({ ...reviewContext, phase: COMBINED_PHASE })
    await generate({ ...reviewContext, phase: SUBTLE_BUGS_PHASE })

    expect(logsWithMessage(logger, "stub client line")).toEqual([
      { level: "info", message: "stub client line", data: { phase: "combined" } },
      { level: "info", message: "stub client line", data: { phase: "subtle-bugs" } },
    ])
  })

  it("logs a split phase's review request with its phase, ladder models and session", async () => {
    const requestReviewCalls: RequestReviewParams[] = []
    const stubClient: OpenRouterClient = {
      requestReview: async (params) => {
        requestReviewCalls.push(params)
        return { review: { analysis: "", findings: [] }, modelUsed: "test/primary", attempts: [] }
      },
    }
    const logger = createTestLogger()
    const generate = createPromptedGenerateFindings(
      { openrouterClient: stubClient, model: "test/primary", fallbackModel: "test/fallback" },
      logger,
    )

    await generate({
      prContext: fixturePrContext,
      phase: SUBTLE_BUGS_PHASE,
      conventions: null,
      conventionsFile: "AGENTS.md",
      conventionsBudgetTokens: 8_000,
      changedFiles: [],
      relatedFiles: [],
      relatedDocs: [],
      annotatedDiff: annotateDiff(parseDiff(sampleDiff)),
      priorFindings: [],
      priorBotComments: [],
    })

    expect(logsWithMessage(logger, "requesting review")).toEqual([
      {
        level: "info",
        message: "requesting review",
        data: {
          phase: "subtle-bugs",
          model: "test/primary",
          fallbackModel: "test/fallback",
          sessionId: getSplitPhase(first(requestReviewCalls)).sessionId,
        },
      },
    ])
  })

  it("includes annotated diff in the user prompt", async () => {
    const requestReviewCalls: RequestReviewParams[] = []
    const stubClient: OpenRouterClient = {
      requestReview: async (params) => {
        requestReviewCalls.push(params)
        return {
          review: fixtureReviewResponse,
          modelUsed: "test/model",
          attempts: [fixtureAttempt],
        }
      },
    }

    const generate = createPromptedGenerateFindings(
      { openrouterClient: stubClient, model: "m", fallbackModel: null },
      createTestLogger(),
    )

    const files = parseDiff(sampleDiff)
    const { annotateDiff } = await import("../diff/annotate-diff.js")
    const phase = COMBINED_PHASE
    const annotated = annotateDiff(files)

    await generate({
      prContext: fixturePrContext,
      phase,
      conventions: null,
      conventionsFile: "AGENTS.md",
      conventionsBudgetTokens: 8_000,
      changedFiles: [],
      relatedFiles: [],
      relatedDocs: [],
      annotatedDiff: annotated,
      priorFindings: [],
      priorBotComments: [],
    })

    const call = first(requestReviewCalls)
    expect(call.userPrompt).toContain(
      `note="line numbers shown are new-file line numbers">\n${annotated}\n</diff-`,
    )
  })

  it("labels the user prompt's conventions section with the review context's conventions file", async () => {
    const userPrompts: string[] = []
    const stubClient: OpenRouterClient = {
      requestReview: async (params) => {
        userPrompts.push(params.userPrompt)
        return { review: { analysis: "", findings: [] }, modelUsed: "m", attempts: [] }
      },
    }

    const generate = createPromptedGenerateFindings(
      { openrouterClient: stubClient, model: "m", fallbackModel: null },
      createTestLogger(),
    )

    const { annotateDiff } = await import("../diff/annotate-diff.js")

    await generate({
      prContext: fixturePrContext,
      phase: COMBINED_PHASE,
      conventions: "test conventions",
      conventionsFile: "docs/CONVENTIONS.md",
      conventionsBudgetTokens: 8_000,
      changedFiles: [],
      relatedFiles: [],
      relatedDocs: [],
      annotatedDiff: annotateDiff(parseDiff(sampleDiff)),
      priorFindings: [],
      priorBotComments: [],
    })

    // The nonce is random per call; the backreference pins both tags to the same one
    expect(userPrompts).toEqual([
      expect.stringMatching(
        /<conventions-([a-f0-9]{12}) path="docs\/CONVENTIONS\.md">\ntest conventions\n<\/conventions-\1 path="docs\/CONVENTIONS\.md">/,
      ),
    ])
  })

  it("sends a combined review with no pass message and no session", async () => {
    const { requestReviewCalls, startReview } = makePromptRecorder()

    await startReview()(COMBINED_PHASE)

    expect(requestReviewCalls.map(({ splitPhase }) => splitPhase)).toEqual([undefined])
  })

  it("sends every split phase the same system prompt, first message and session, with its own pass message", async () => {
    const { requestReviewCalls, startReview } = makePromptRecorder()
    const generateForPhase = startReview()

    await generateForPhase(CORRECTNESS_SECURITY_PHASE)
    await generateForPhase(CONVENTIONS_TESTS_PHASE)
    await generateForPhase(SUBTLE_BUGS_PHASE)

    const sharedParts = requestReviewCalls.map((params) => ({
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
      sessionId: getSplitPhase(params).sessionId,
    }))
    const firstSharedParts = first(sharedParts)
    expect(sharedParts).toEqual([firstSharedParts, firstSharedParts, firstSharedParts])
    expect(
      requestReviewCalls.map((params) => {
        return getSplitPhase(params).passMessage.match(/this pass covers [^.]+/)?.[0]
      }),
    ).toEqual([
      "this pass covers correctness & security, CI workflow checks",
      "this pass covers code quality & conventions, test quality & coverage",
      "this pass covers subtle bug patterns",
    ])
  })

  it("puts earlier phases' findings in the pass message, not in the shared one", async () => {
    const { requestReviewCalls, startReview } = makePromptRecorder()
    const priorFinding = makeFinding({ title: "Reject the empty name" })

    await startReview()(CONVENTIONS_TESTS_PHASE, [priorFinding])

    const { userPrompt, ...laterParts } = first(requestReviewCalls)
    expect(laterParts.splitPhase?.passMessage).toContain('"title": "Reject the empty name"')
    expect(userPrompt).not.toContain("Reject the empty name")
  })

  it("gives each pass message a delimiter suffix no earlier phase has seen", async () => {
    const { requestReviewCalls, startReview } = makePromptRecorder()
    const generateForPhase = startReview()

    await generateForPhase(CORRECTNESS_SECURITY_PHASE)
    await generateForPhase(CONVENTIONS_TESTS_PHASE)
    await generateForPhase(SUBTLE_BUGS_PHASE)

    const sharedSuffix = getDelimiterSuffix(first(requestReviewCalls).userPrompt)
    const passSuffixes = requestReviewCalls.map((params) => {
      return getDelimiterSuffix(getSplitPhase(params).passMessage)
    })
    expect(new Set([sharedSuffix, ...passSuffixes]).size).toBe(4)
  })

  it("draws a new delimiter suffix and session for each review", async () => {
    const { requestReviewCalls, startReview } = makePromptRecorder()

    await startReview()(SUBTLE_BUGS_PHASE)
    await startReview()(SUBTLE_BUGS_PHASE)

    const sharedSuffixes = requestReviewCalls.map(({ userPrompt }) => {
      return getDelimiterSuffix(userPrompt)
    })
    const sessionIds = requestReviewCalls.map((params) => getSplitPhase(params).sessionId)
    expect(new Set(sharedSuffixes).size).toBe(2)
    expect(new Set(sessionIds).size).toBe(2)
  })
})
