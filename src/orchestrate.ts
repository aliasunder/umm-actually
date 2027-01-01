import { randomUUID } from "node:crypto"
import { posix } from "node:path"
import { DateTime } from "luxon"
import parseDiff from "parse-diff"
import type { ActionConfig } from "./config.js"
import { computeCommentableLines, newFilePath } from "./diff/commentable-lines.js"
import { annotateDiff } from "./diff/annotate-diff.js"
import {
  createExclusionMatcher,
  describeExcludedFile,
  partitionExcludedFiles,
  renderExcludedFilesNote,
  summarizeExclusionSources,
  type ExcludedDiffFile,
} from "./diff/exclusion.js"
import { decodeQuotedFilePaths } from "./diff/quoted-paths.js"
import { describeError, type Logger } from "./logger.js"
import type { CheckRunConclusion, CheckRunOutput, GithubClient } from "./github/client.js"
import type { PrContext, ResolvedEvent } from "./github/event.js"
import {
  ReviewRequestError,
  type OpenRouterClient,
  type StructuredReviewResult,
} from "./openrouter/client.js"
import { renderCostSummary, type PhaseAttempt } from "./openrouter/cost-summary.js"
import {
  renderInvalidSettingsDetail,
  renderPullRequestSettingsNote,
  SETTINGS_HELP_LINE,
  suggestReviewComment,
  type PullRequestSettings,
} from "./pull-request-settings.js"
import type { ContextReader } from "./context/workspace.js"
import {
  buildStatusComment,
  coalesceAnchors,
  extractAnchors,
  ANCHOR_PATTERN,
  findDuplicateMatch,
  mapFindingsToReview,
  renderBeyondDiffFinding,
  renderRejectedPathFinding,
  renderReroutedFinding,
  REVIEW_MARKER,
  STATUS_ANCHOR,
  type AnchorEntry,
  type ReviewComment,
} from "./review/comment-mapping.js"
import {
  buildContextNotes,
  buildConventionsNote,
  classifyConventionsCoverage,
  findAbsentPriorityDocs,
  findInContextPriorityDocs,
} from "./review/context-notes.js"
import type { AttributedFinding, Finding } from "./review/finding.js"
import { renderCodeSpan } from "./review/markdown.js"
import { resolveStages, type ReviewPhase } from "./review/phases.js"
import {
  buildPassMessage,
  buildSystemPrompt,
  buildUserPrompt,
  conventionsRenderInFull,
  estimateTokens,
  generateDelimiterNonce,
  type PriorBotComment,
  type PromptFile,
} from "./review/prompt.js"
import { filterNonFindings } from "./review/filter-non-findings.js"
import {
  filterUnknownFileFindings,
  type UnknownFileFilterResult,
} from "./review/filter-unknown-file-findings.js"
import { mergePhaseFindings } from "./review/merge-phase-findings.js"
import { renderReviewSummary } from "./review/review-summary.js"
import {
  AllPhasesFailedError,
  runStages,
  type PhaseOutcome,
  type RunPhase,
} from "./review/run-stages.js"
import { selectFindings } from "./review/select-findings.js"
import { normalizeWorkspacePath } from "./review/workspace-path.js"

/** The priority-doc floor, as a share of the context budget. readContextFiles
 *  says which reads the floor protects priority docs from. */
const PRIORITY_DOCS_BUDGET_FLOOR_RATIO = 0.1

/** The most a diff may use, as a share of the context budget. A larger diff skips
 *  the review. Context files get whatever the diff leaves. */
const DIFF_BUDGET_LIMIT_RATIO = 0.5

export type ReviewContext = {
  prContext: PrContext
  phase: ReviewPhase
  conventions: string | null
  conventionsFile: string
  conventionsBudgetTokens: number
  changedFiles: PromptFile[]
  relatedFiles: PromptFile[]
  relatedDocs: PromptFile[]
  annotatedDiff: string
  priorFindings: Finding[]
  priorBotComments: PriorBotComment[]
}

export type GenerateFindings = (reviewContext: ReviewContext) => Promise<StructuredReviewResult>

/** How each review phase ended; a failed phase's findings are absent from
 *  the run and its reason is the error text, not a remediation. */
type PhaseStatus =
  { phase: string; status: "completed" } | { phase: string; status: "failed"; reason: string }

export type OrchestrateResult = {
  findingsCount: number
  reviewUrl: string
  /** Routed model slugs the completed phases used, comma-joined when they differ. */
  modelUsed: string
  skippedReason: string
  phases: PhaseStatus[]
  reviewSummaryMarkdown: string | null
  costSummaryMarkdown: string | null
  /** PR-facing line when the conventions file was truncated; null otherwise. */
  conventionsNote: string | null
}

export type OrchestrateDeps = {
  /** The values in force for this PR: the workflow's inputs, with the PR's own
   *  settings put over them. */
  config: ActionConfig
  pullRequestSettings: PullRequestSettings
  resolvedEvent: ResolvedEvent
  githubClient: GithubClient
  contextReader: ContextReader
  generateFindings: GenerateFindings
  remainingReviewMs: () => number
  /** Hooks the check-run cancellation cleanup into the process's signal
   *  handling (main.ts wires it to SIGINT/SIGTERM); returns an unregister.
   *  Optional so the pipeline stays runnable without process wiring. */
  registerCancellationCleanup?: (cleanup: () => Promise<void>) => () => void
}

/** Bounds the token cost of prior bot comments in the prompt. A finding runs to
 *  about 300 tokens and a reply to about 85, so 100 answered findings take
 *  roughly 39,000, on top of contextBudgetTokens. */
const PRIOR_COMMENT_CAP = 100

/** Strips the trailing dedup anchor from a comment body so the model
 *  doesn't see the dedup infrastructure in the prior-comments section. */
const stripAnchorComment = (body: string): string => {
  // trimEnd removes the newlines before the anchor, because a pattern that starts
  // with `\n*` takes quadratic time on a long run of newlines
  return body.replace(ANCHOR_PATTERN, "").trimEnd()
}

/** detail carries multi-line context (e.g. the excluded-file list) that
 *  belongs in the review body but not in the one-line check-run title. */
const buildSkipBody = ({
  reason,
  detail,
  pullRequestSettingsNote,
}: {
  reason: string
  detail?: string | undefined
  pullRequestSettingsNote: string | null
}): string => {
  return [
    "**umm-actually** — review skipped",
    reason,
    detail,
    pullRequestSettingsNote && `_${pullRequestSettingsNote}_`,
    "---\n*umm-actually*",
  ]
    .filter(Boolean)
    .join("\n\n")
}

/** What a maintainer can do about a diff over the limit: a comment that raises
 *  the budget for this PR, or the largest files to leave out. */
const renderDiffBudgetAdvice = ({
  reviewableFiles,
  diffTokens,
  pullRequestSettings,
}: {
  reviewableFiles: parseDiff.File[]
  diffTokens: number
  pullRequestSettings: PullRequestSettings
}): string => {
  // Room for the diff to grow by a tenth before it is skipped again
  const DIFF_GROWTH_FACTOR = 1.1

  // A person reads the number and may change it, so it is a round one
  const BUDGET_ROUNDING_TOKENS = 100_000

  // Enough to show what makes the diff large without filling the notice
  const LARGEST_FILES_SHOWN = 5

  const neededBudget = (diffTokens * DIFF_GROWTH_FACTOR) / DIFF_BUDGET_LIMIT_RATIO
  const suggestedBudget = Math.ceil(neededBudget / BUDGET_ROUNDING_TOKENS) * BUDGET_ROUNDING_TOKENS
  const suggestedComment = suggestReviewComment({
    pullRequestSettings,
    newSetting: { name: "context_budget_tokens", value: String(suggestedBudget) },
  })

  const largestFiles = reviewableFiles
    .map((file) => ({
      path: newFilePath(file) ?? file.from ?? "(unknown)",
      tokens: estimateTokens(annotateDiff([file])),
    }))
    .toSorted((left, right) => right.tokens - left.tokens)
    .slice(0, LARGEST_FILES_SHOWN)

  return [
    "To review this PR anyway, raise its budget with the comment below. The budget has to fit your model's context window, and the comment counts only when its author can write to this repository.",
    `\`\`\`text\n${suggestedComment}\n\`\`\``,
    "Or leave files out of the review with `diff_exclude_paths`. The largest files in the diff:",
    largestFiles
      .map(({ path, tokens }) => `- ${renderCodeSpan(path)} (${tokens} tokens)`)
      .join("\n"),
    SETTINGS_HELP_LINE,
  ].join("\n\n")
}

/** A prior bot comment with the time it was posted, an ISO 8601 string in UTC. */
type DatedBotComment = PriorBotComment & { createdAt: string }

/** The newest prior bot comments, oldest first, without their dedup anchors.
 *  Inline and issue comments are ordered together, so neither kind is cut
 *  before the other. */
const selectPriorBotComments = (
  comments: ReadonlyArray<DatedBotComment>,
  logger: Logger,
): PriorBotComment[] => {
  const commentsOldestFirst = comments.toSorted((left, right) => {
    return (
      DateTime.fromISO(left.createdAt).toMillis() - DateTime.fromISO(right.createdAt).toMillis()
    )
  })
  const newestComments = commentsOldestFirst.slice(-PRIOR_COMMENT_CAP)

  if (newestComments.length < commentsOldestFirst.length) {
    logger.info("oldest prior bot comments left out of the prompt", {
      sentCount: newestComments.length,
      leftOutCount: commentsOldestFirst.length - newestComments.length,
    })
  }

  return newestComments.map(({ body, thread }) => ({ body: stripAnchorComment(body), thread }))
}

type InlineCommentState = {
  anchors: AnchorEntry[]
  comments: DatedBotComment[]
}

/** Anchors, bodies and threads of the bot's inline review comments. When the
 *  fetch fails, the run knows no earlier inline finding and no reply, so a
 *  finding can post again. A duplicate beats losing a finding. */
const fetchInlineCommentState = async (
  { githubClient, prNumber }: { githubClient: GithubClient; prNumber: number },
  logger: Logger,
): Promise<InlineCommentState> => {
  try {
    const existingComments = await githubClient.fetchBotReviewComments({
      prNumber,
    })
    return {
      anchors: extractAnchors(existingComments),
      comments: existingComments.map(
        ({ body, createdAt, path, line, isResolved, maintainerReplies }) => ({
          body,
          createdAt,
          // originalLine stays out, because an old line number would point the model
          // at other code
          thread: { path, line, isResolved, maintainerReplies },
        }),
      ),
    }
  } catch (fetchError) {
    logger.warn("failed to fetch inline comments — treating their findings as new", {
      error: describeError(fetchError),
    })
    return { anchors: [], comments: [] }
  }
}

type IssueCommentState = {
  statusCommentExists: boolean
  anchors: AnchorEntry[]
  findingComments: DatedBotComment[]
}

/** The bot's issue comments carry the rest of the cross-run state: the
 *  status comment's presence (the first-run signal) and dedup anchors from
 *  finding issue comments (anchor-line positions — issue comments aren't
 *  line-tracked). When the fetch fails, the run continues as if the bot had posted
 *  no issue comments, so a standalone finding can post again. */
const fetchIssueCommentState = async (
  { githubClient, prNumber }: { githubClient: GithubClient; prNumber: number },
  logger: Logger,
): Promise<IssueCommentState> => {
  try {
    const comments = await githubClient.fetchBotIssueComments({ prNumber })

    // startsWith, not includes: a finding comment's model-generated text
    // could quote the marker mid-body and misclassify the run as a re-run.
    const isStatusComment = (comment: { body: string }): boolean => {
      return comment.body.startsWith(STATUS_ANCHOR)
    }
    const findingComments = comments.filter((comment) => !isStatusComment(comment))

    return {
      statusCommentExists: comments.some(isStatusComment),
      // Issue comments carry no line position — extractAnchors falls back
      // to the line embedded in the anchor key
      anchors: extractAnchors(
        findingComments.map((comment) => ({
          body: comment.body,
          line: null,
          originalLine: null,
        })),
      ),
      findingComments: findingComments.map((comment) => ({ ...comment, thread: null })),
    }
  } catch (fetchError) {
    logger.warn("failed to fetch issue comments — treating as a first run", {
      error: describeError(fetchError),
    })
    return { statusCommentExists: false, anchors: [], findingComments: [] }
  }
}

type InlinePostOutcome = {
  url: string
  /** Every inline finding when GitHub rejected the review, re-routed to issue
   *  comments. One bad anchor fails the whole review. */
  rerouted: AttributedFinding[]
  /** Inline comments that actually landed — zero when the post failed. */
  postedCount: number
}

/** Posts the anchorable findings as one review with an invisible marker
 *  body — the batching vehicle, not a narrative surface. A 422 re-routes
 *  the findings to issue comments; any other failure leaves them unposted,
 *  where the missing anchors make the next run re-report them. */
const postInlineFindings = async (
  {
    githubClient,
    prNumber,
    commitId,
    comments,
    inlineFindings,
  }: {
    githubClient: GithubClient
    prNumber: number
    commitId: string
    comments: ReviewComment[]
    inlineFindings: AttributedFinding[]
  },
  logger: Logger,
): Promise<InlinePostOutcome> => {
  if (comments.length === 0) return { url: "", rerouted: [], postedCount: 0 }
  try {
    const result = await githubClient.postFindingsReview({
      prNumber,
      commitId,
      body: REVIEW_MARKER,
      comments,
    })

    // githubClient already warns about the 422 with the rejected comment count
    if (result.kind === "rejected") {
      return { url: "", rerouted: inlineFindings, postedCount: 0 }
    }
    logger.info("findings review posted", {
      reviewUrl: result.url,
      inlineCount: comments.length,
      locations: comments.map((comment) => `${comment.path}:${comment.line}`),
    })
    return { url: result.url, rerouted: [], postedCount: comments.length }
  } catch (postError) {
    logger.warn("failed to post findings review — findings will re-report next run", {
      error: describeError(postError),
    })
    return { url: "", rerouted: [], postedCount: 0 }
  }
}

const SKIPPED_RESULT_BASE: Omit<OrchestrateResult, "reviewUrl" | "skippedReason"> = {
  findingsCount: 0,
  modelUsed: "",
  phases: [],
  reviewSummaryMarkdown: null,
  costSummaryMarkdown: null,
  conventionsNote: null,
}

type CheckRunHandle = { checkRunId: number } | null

/** A token without `checks: write` (the permission is optional for consumers)
 *  degrades to an unbranded run and never fails the review. */
const createCheckRunSafely = async (
  { githubClient, headSha }: { githubClient: GithubClient; headSha: string },
  logger: Logger,
): Promise<CheckRunHandle> => {
  const CHECK_RUN_NAME = "umm-actually"
  try {
    const checkRun = await githubClient.createCheckRun({
      headSha,
      name: CHECK_RUN_NAME,
    })
    logger.info("check run created", { checkRunId: checkRun.checkRunId })
    return checkRun
  } catch (createError) {
    logger.warn("failed to create check run — review continues without one", {
      error: describeError(createError),
    })
    return null
  }
}

/** No-op without a handle; an update failure only costs the check its
 *  conclusion (it lingers in progress), so it never masks the review
 *  outcome or the pipeline error being propagated. */
const completeCheckRunSafely = async (
  {
    githubClient,
    checkRun,
    conclusion,
    output,
  }: {
    githubClient: GithubClient
    checkRun: CheckRunHandle
    conclusion: CheckRunConclusion
    output: CheckRunOutput
  },
  logger: Logger,
): Promise<void> => {
  if (!checkRun) return
  try {
    await githubClient.updateCheckRun({
      checkRunId: checkRun.checkRunId,
      conclusion,
      output,
    })
    logger.info("check run completed", {
      checkRunId: checkRun.checkRunId,
      conclusion,
    })
  } catch (updateError) {
    logger.warn("failed to complete check run — it will linger in progress", {
      checkRunId: checkRun.checkRunId,
      error: describeError(updateError),
    })
  }
}

/** Maps the pipeline outcome to the check's conclusion and details page.
 *  The conclusion grades the run, not the code:
 *  - `success` for a completed review, with or without findings (the count
 *    lives in the title). A review that lost some phases still ran and
 *    posted, so it stays `success` and the title carries the gap.
 *  - `neutral` for a skip — no review happened.
 *  - `failure` only when the pipeline itself errors.
 *
 *  Only the `success` summaries carry the conventions-truncation note; a
 *  skip never builds a prompt, so it has no note. */
const resolveCheckRunCompletion = ({
  result,
  costSummaryMarkdown,
}: {
  result: OrchestrateResult
  costSummaryMarkdown: string | null
}): { conclusion: CheckRunConclusion; output: CheckRunOutput } => {
  const costSection = costSummaryMarkdown ? `\n\n${costSummaryMarkdown}` : ""

  if (result.skippedReason) {
    return {
      conclusion: "neutral",
      output: {
        title: `Skipped — ${result.skippedReason}`,
        summary: `Review skipped: ${result.skippedReason}${costSection}`,
      },
    }
  }

  const incompletePhases = result.phases.filter((phase) => phase.status === "failed")
  const incompleteSuffix =
    incompletePhases.length === 0
      ? ""
      : ` (${incompletePhases.length} of ${result.phases.length} phases incomplete)`
  const incompleteSection =
    incompletePhases.length === 0
      ? ""
      : `\n\nIncomplete phases: ${incompletePhases
          .map((phase) => `\`${phase.phase}\` (${phase.reason})`)
          .join(", ")}`
  const conventionsSection = result.conventionsNote ? `\n\n${result.conventionsNote}` : ""

  if (result.findingsCount === 0) {
    return {
      conclusion: "success",
      output: {
        title: `No findings above threshold${incompleteSuffix}`,
        summary: `Reviewed with \`${result.modelUsed}\` — no findings above threshold.${incompleteSection}${conventionsSection}${costSection}`,
      },
    }
  }
  const findingsLabel =
    result.findingsCount === 1 ? "1 finding" : `${result.findingsCount} findings`
  return {
    conclusion: "success",
    output: {
      title: `${findingsLabel}${incompleteSuffix}`,
      summary: `Reviewed with \`${result.modelUsed}\` — ${findingsLabel} posted.${incompleteSection}${conventionsSection}${costSection}`,
    },
  }
}

type CompletedPhase = Extract<PhaseOutcome, { status: "completed" }>

const describePhaseOutcome = (outcome: PhaseOutcome): PhaseStatus => {
  if (outcome.status === "completed") {
    return { phase: outcome.phase.id, status: "completed" }
  }
  return {
    phase: outcome.phase.id,
    status: "failed",
    reason: describeError(outcome.error),
  }
}

/** A failed phase's billed attempts ride on the client's error; any other
 *  failure reached no provider and billed nothing. */
const phaseAttempts = (outcome: PhaseOutcome): PhaseAttempt[] => {
  const tag = (attempts: StructuredReviewResult["attempts"]) => {
    return attempts.map((attempt) => ({ ...attempt, phase: outcome.phase.id }))
  }

  if (outcome.status === "completed") return tag(outcome.result.attempts)
  if (outcome.error instanceof ReviewRequestError) return tag(outcome.error.attempts)
  return []
}

type FilteredPhaseFindings = {
  findings: AttributedFinding[]
  droppedAsNonFinding: number
  droppedAsUnknownFile: number
  droppedAsExcludedFile: number
}

/** Drops non-findings and findings on files the model never saw. A kept
 *  finding whose `file` matched only once `&quot;` was decoded comes back
 *  with the decoded `file`. */
const filterPhaseFindings = (
  {
    outcome,
    filterFindingFiles,
  }: {
    outcome: CompletedPhase
    filterFindingFiles: (findings: Finding[]) => UnknownFileFilterResult
  },
  logger: Logger,
): FilteredPhaseFindings => {
  const { findings: realFindings, droppedAsNonFinding } = filterNonFindings(
    outcome.result.review.findings,
  )
  const {
    findings,
    droppedAsUnknownFile: unknownFileFindings,
    droppedAsExcludedFile: excludedFileFindings,
    unescapedFileRewrites,
  } = filterFindingFiles(realFindings)

  // Each drop warns on its own because it is a model-quality event, not loop
  // chatter. The title is left out because the model wrote it about a file it
  // was never given, so it is unverified text.
  for (const finding of unknownFileFindings) {
    logger.warn("dropping finding: file not in prompt context", {
      phase: outcome.phase.id,
      file: finding.file,
      line: finding.line,
      category: finding.category,
    })
  }

  // An excluded file's path is in the excluded-files note, and an excluded
  // conventions file's content is in the prompt. A separate message points
  // the operator at the exclusion rule, not at context assembly.
  for (const finding of excludedFileFindings) {
    logger.warn("dropping finding: file excluded from the review diff", {
      phase: outcome.phase.id,
      file: finding.file,
      line: finding.line,
      category: finding.category,
    })
  }

  // A rewritten file changes where the finding posts and its dedup anchor, so
  // the log keeps both spellings. It logs at debug, not warn, because the
  // finding still posts, on the path the prompt gave.
  for (const { writtenFile, finding } of unescapedFileRewrites) {
    logger.debug("resolved escaped finding file to a prompt path", {
      phase: outcome.phase.id,
      writtenFile,
      resolvedFile: finding.file,
      line: finding.line,
    })
  }

  return {
    findings: findings.map((finding) => ({
      ...finding,
      modelUsed: outcome.result.modelUsed,
    })),
    droppedAsNonFinding,
    droppedAsUnknownFile: unknownFileFindings.length,
    droppedAsExcludedFile: excludedFileFindings.length,
  }
}

/** Renders the check-run summary when the pipeline throws. Appends
 *  a cost table when every phase failed — the operator still pays. */
const describePipelineFailure = ({
  pipelineError,
  includeCostSummary,
}: {
  pipelineError: unknown
  includeCostSummary: boolean
}): string => {
  const description = describeError(pipelineError)

  if (!includeCostSummary || !(pipelineError instanceof AllPhasesFailedError)) {
    return description
  }

  const attempts = pipelineError.outcomes.flatMap(phaseAttempts)

  if (attempts.length === 0) return description

  const modelUsed = [...new Set(attempts.map((attempt) => attempt.model))].join(", ")

  return `${description}\n\n${renderCostSummary({ attempts, modelUsed })}`
}

/** The conventions entry of the "context sent to model" log. */
const describeConventionsContext = ({
  conventionsFile,
  conventionsFound,
  conventionsReadInFullByPriorityDocs,
}: {
  conventionsFile: string
  conventionsFound: boolean
  conventionsReadInFullByPriorityDocs: boolean
}): string => {
  if (!conventionsFound) return "not found"

  if (conventionsReadInFullByPriorityDocs) {
    return `${conventionsFile} (suppressed — full copy in priority docs)`
  }

  return conventionsFile
}

const sumBy = <Item>(items: Item[], valueOf: (item: Item) => number): number => {
  return items.reduce((sum, item) => sum + valueOf(item), 0)
}

const incompletePhaseIds = (phases: PhaseStatus[]): string[] => {
  return phases.filter((phase) => phase.status === "failed").map((phase) => phase.phase)
}

/** The files the prompt carries besides the conventions file, by the read that
 *  found them, and the token figures the run log and the job summary report. */
type ContextFiles = {
  changedFiles: PromptFile[]
  relatedFiles: PromptFile[]
  /** Related files the `max_related_files` count left out. */
  relatedFilesExcludedPaths: string[]
  /** In the order the priority_docs input lists them. */
  priorityDocFiles: PromptFile[]
  /** Docs sent because they mention a changed path. */
  mentionMatchedDocs: PromptFile[]
  /** Mention-matched docs the `max_related_docs` count left out. */
  docsExcludedPaths: string[]
  /** Paths whose full text the prompt carries outside the priority-doc
   *  section, so a priority doc among them is in context without being read. */
  pathsSentInFullElsewhere: string[]
  /** What the early priority-doc read spent plus what was held back for the
   *  late one. */
  priorityDocReservedTokens: number
  /** What the late priority-doc read left for the mention-matched docs. */
  mentionMatchedDocsBudgetTokens: number
}

/** Reads the workspace files the prompt carries within the tokens the diff
 *  leaves. Every read spends from what the reads before it left, and skips a
 *  path whose full text the prompt already has:
 *  1. Early priority-doc read, which may spend up to the priority-doc floor. It
 *     runs first so a large PR cannot crowd every priority doc out.
 *  2. Changed files. They may use whatever the early read did not spend.
 *  3. Related files, the callers of the changed code. While a priority doc is
 *     still missing, the unspent part of the floor is held back from them.
 *  4. Late priority-doc read, which retries the missing docs with everything
 *     left, the held-back tokens included.
 *  5. Docs that mention a changed path. */
const readContextFiles = async ({
  config,
  contextReader,
  changedPaths,
  reviewablePriorityDocs,
  diffExcludedPaths,
  conventionsSentInFull,
  fileBudgetTokens,
}: {
  config: ActionConfig
  contextReader: ContextReader
  changedPaths: string[]
  /** The configured priority docs that diff exclusion left in the review. */
  reviewablePriorityDocs: string[]
  diffExcludedPaths: string[]
  /** True when the prompt's conventions section carries the whole file. */
  conventionsSentInFull: boolean
  /** The context budget minus the diff. The conventions section has a budget
   *  of its own and is not counted here. */
  fileBudgetTokens: number
}): Promise<ContextFiles> => {
  // Read 1: priority docs, up to the floor. The clamp to the file budget is
  // defensive: the pipeline skips a diff over half the context budget, so the
  // file budget is larger than the floor.
  const priorityDocFloorTokens = Math.min(
    Math.floor(config.contextBudgetTokens * PRIORITY_DOCS_BUDGET_FLOOR_RATIO),
    fileBudgetTokens,
  )

  // Reads 2 to 4 list the conventions file among the paths they must not send
  // again. Read 1 drops it from the docs it asks for instead, so read 1 is
  // skipped when no other doc needs it.
  const conventionsPathIfSentInFull = conventionsSentInFull ? [config.conventionsFile] : []
  const normalizedConventionsPath = posix.normalize(config.conventionsFile)
  const priorityDocsOutsideConventions = conventionsSentInFull
    ? reviewablePriorityDocs.filter((docPath) => {
        return posix.normalize(docPath) !== normalizedConventionsPath
      })
    : reviewablePriorityDocs

  // A changed doc that misses this read can still arrive as a changed file, so
  // unchanged docs go first. Each group keeps its configured order.
  const normalizedChangedPaths = new Set(
    changedPaths.map((changedPath) => posix.normalize(changedPath)),
  )
  const isChangedDoc = (docPath: string): boolean => {
    return normalizedChangedPaths.has(posix.normalize(docPath))
  }
  const priorityDocsInReadOrder = [
    ...priorityDocsOutsideConventions.filter((docPath) => !isChangedDoc(docPath)),
    ...priorityDocsOutsideConventions.filter(isChangedDoc),
  ]

  const needsEarlyDocRead = priorityDocsInReadOrder.length > 0 && priorityDocFloorTokens > 0
  const earlyDocRead = needsEarlyDocRead
    ? await contextReader.readPriorityDocs({
        priorityDocs: priorityDocsInReadOrder,
        budgetTokens: priorityDocFloorTokens,
        excludePaths: [],
      })
    : { files: [], remainingTokens: priorityDocFloorTokens }
  const earlyDocPaths = earlyDocRead.files.map((file) => file.path)
  const unspentFloorTokens = earlyDocRead.remainingTokens
  const earlyDocTokens = priorityDocFloorTokens - unspentFloorTokens

  // Read 2: changed files. One whose full text the prompt already has is sent
  // diff-only.
  const changedFileRead = await contextReader.readChangedFiles({
    changedPaths,
    budgetTokens: fileBudgetTokens - earlyDocTokens,
    diffOnlyPaths: [...conventionsPathIfSentInFull, ...earlyDocPaths],
  })
  const tokensAfterChangedFiles = changedFileRead.remainingTokens
  const fullChangedFilePaths = changedFileRead.files
    .filter((file) => file.includedAs === "full")
    .map((file) => file.path)

  // Read 3: related files. A priority doc whose full text is not in the prompt
  // yet needs the late read. The early read does not report why it left a doc
  // out, so a configured doc that does not exist counts as well, and holds
  // tokens back from related files on every run.
  const normalizedPathsSentSoFar = new Set(
    [...earlyDocPaths, ...fullChangedFilePaths, ...conventionsPathIfSentInFull].map((sentPath) => {
      return posix.normalize(sentPath)
    }),
  )
  const needsLateDocRead = reviewablePriorityDocs.some((docPath) => {
    return !normalizedPathsSentSoFar.has(posix.normalize(docPath))
  })

  // Changed files may have used part of the unspent floor, so no more than what
  // they left can be held back
  const heldBackTokens = needsLateDocRead
    ? Math.min(unspentFloorTokens, tokensAfterChangedFiles)
    : 0

  // The scan skips changed files itself, so they are not listed here
  const relatedFileRead = config.traceRelatedFiles
    ? await contextReader.findRelatedFiles({
        changedPaths,
        budgetTokens: tokensAfterChangedFiles - heldBackTokens,
        excludePaths: [...diffExcludedPaths, ...earlyDocPaths, ...conventionsPathIfSentInFull],
      })
    : { files: [], excludedByCapPaths: [] }

  // Read 4: the priority docs still missing. heldBackTokens is not subtracted
  // here, because those tokens were kept from related files for this read. The
  // related-file scan does not return what it spent, so its spend is counted
  // with the same estimate the scan uses. The clamp is defensive: the scan
  // stays within its budget.
  const relatedFileTokens = sumBy(relatedFileRead.files, (file) => estimateTokens(file.content))
  const lateDocBudgetTokens = Math.max(0, tokensAfterChangedFiles - relatedFileTokens)

  // Two kinds of path are left out on purpose:
  // - Early-read docs, which the prompt carries in the priority-doc section.
  //   Listing them would report them as already in context as well as read.
  // - Changed files sent diff-only, whose full text the prompt still lacks.
  const pathsSentInFullElsewhere = [
    ...fullChangedFilePaths,
    ...relatedFileRead.files.map((file) => file.path),
    ...conventionsPathIfSentInFull,
  ]
  const lateDocRead = needsLateDocRead
    ? await contextReader.readPriorityDocs({
        priorityDocs: reviewablePriorityDocs,
        budgetTokens: lateDocBudgetTokens,
        excludePaths: [...earlyDocPaths, ...pathsSentInFullElsewhere],
      })
    : { files: [], remainingTokens: lateDocBudgetTokens }

  // The two reads together can return docs out of their configured order
  const configuredDocOrder = reviewablePriorityDocs.map((docPath) => posix.normalize(docPath))
  const priorityDocFiles = [...earlyDocRead.files, ...lateDocRead.files].toSorted(
    (leftFile, rightFile) => {
      return (
        configuredDocOrder.indexOf(posix.normalize(leftFile.path)) -
        configuredDocOrder.indexOf(posix.normalize(rightFile.path))
      )
    },
  )

  // Read 5: docs that mention a changed path. Every configured priority doc is
  // excluded, whether it was read, left out or excluded from the diff, because
  // the priority-doc reads own those paths. The scan skips changed files
  // itself, and it reads other file types than the related-file scan.
  const mentionMatchedDocRead = config.traceRelatedFiles
    ? await contextReader.findRelatedDocs({
        changedPaths,
        budgetTokens: lateDocRead.remainingTokens,
        conventionsFile: config.conventionsFile,
        excludePaths: [...config.priorityDocs, ...diffExcludedPaths],
      })
    : { files: [], excludedByCapPaths: [] }

  return {
    changedFiles: changedFileRead.files,
    relatedFiles: relatedFileRead.files,
    relatedFilesExcludedPaths: relatedFileRead.excludedByCapPaths,
    priorityDocFiles,
    mentionMatchedDocs: mentionMatchedDocRead.files,
    docsExcludedPaths: mentionMatchedDocRead.excludedByCapPaths,
    pathsSentInFullElsewhere,
    priorityDocReservedTokens: earlyDocTokens + heldBackTokens,
    mentionMatchedDocsBudgetTokens: lateDocRead.remainingTokens,
  }
}

/** Gathers what the prompt carries besides the diff, and describes it for the
 *  finding filter, the status comment and the job summary. */
const assembleReviewContext = async (
  {
    config,
    contextReader,
    reviewableFiles,
    excludedDiffFiles,
    diffTokens,
  }: {
    config: ActionConfig
    contextReader: ContextReader
    reviewableFiles: parseDiff.File[]
    excludedDiffFiles: ExcludedDiffFile[]
    diffTokens: number
  },
  logger: Logger,
) => {
  // The excluded-files note tells the model these files' content is not shown,
  // so no read below may bring that content back in. Excluded paths arrive
  // normalized, so only the configured doc paths are normalized here.
  const diffExcludedPaths = excludedDiffFiles.map((file) => file.path)
  const diffExcludedPathSet = new Set(diffExcludedPaths)
  const reviewablePriorityDocs = config.priorityDocs.filter(
    (docPath) => !diffExcludedPathSet.has(posix.normalize(docPath)),
  )

  // A rename contributes its old path too, so the import scanner finds
  // callers that still reference the pre-rename path. The changed-file read
  // sends that path diff-only, because the checkout no longer has the file.
  const changedPaths = reviewableFiles.flatMap((file) => {
    const toPath = newFilePath(file)
    const fromPath = file.from

    // A deleted file has no new path, because parse-diff sets `to` to
    // "/dev/null" whenever it sets `deleted`. deletedPaths holds its old path
    if (!toPath) return []

    // parse-diff sets `from` to "/dev/null" for an added file, as it sets `to`
    // for a deleted one. `from` is undefined only when parse-diff cannot read
    // the file's diff header. Neither value is a pre-rename path worth tracing
    if (!fromPath || fromPath === "/dev/null" || fromPath === toPath) return [toPath]

    return [toPath, fromPath]
  })
  const deletedPaths = reviewableFiles.flatMap((file) => {
    return file.deleted && file.from ? [file.from] : []
  })

  const conventions = await contextReader.readConventions({
    conventionsFile: config.conventionsFile,
  })

  // The conventions file has its own prompt section. When that section carries
  // the whole file, no other read sends a second copy. When it truncates the
  // file, the other reads stay free to send the only full one.
  const conventionsSentInFull =
    conventions !== null && conventionsRenderInFull(conventions, config.conventionsBudgetTokens)

  const {
    changedFiles,
    relatedFiles,
    relatedFilesExcludedPaths,
    priorityDocFiles,
    mentionMatchedDocs,
    docsExcludedPaths,
    pathsSentInFullElsewhere,
    priorityDocReservedTokens,
    mentionMatchedDocsBudgetTokens,
  } = await readContextFiles({
    config,
    contextReader,
    changedPaths,
    reviewablePriorityDocs,
    diffExcludedPaths,
    conventionsSentInFull,
    fileBudgetTokens: config.contextBudgetTokens - diffTokens,
  })

  // A new conventions file's diff hunks carry every line of it. A binary file's
  // diff has no hunks, so it carries nothing.
  const conventionsAddedInDiff = reviewableFiles.some((file) => {
    const toPath = newFilePath(file)

    // Every added file has a new path, so this check skips no added file. It
    // narrows toPath's type for the comparison below.
    if (!toPath) return false

    return (
      Boolean(file.new) &&
      file.chunks.length > 0 &&
      posix.normalize(toPath) === posix.normalize(config.conventionsFile)
    )
  })

  // Runs after the reads because, when the conventions section truncates, the
  // classifier looks for a full copy among the files read above. Its `full`
  // status is the same fits-in-section check as conventionsSentInFull.
  const conventionsCoverage = classifyConventionsCoverage({
    conventions,
    conventionsFile: config.conventionsFile,
    conventionsBudgetTokens: config.conventionsBudgetTokens,
    priorityDocFiles,
    changedFiles,
    relatedFiles,
    conventionsAddedInDiff,
  })
  const conventionsNote = buildConventionsNote({
    conventionsCoverage,
    conventionsFile: config.conventionsFile,
    // The raw input, not reviewablePriorityDocs: a listing the diff exclusion
    // dropped still means the operator listed the file, so the note must not
    // advise listing it
    listedInPriorityDocs: config.priorityDocs.some((docPath) => {
      return posix.normalize(docPath) === posix.normalize(config.conventionsFile)
    }),
  })

  // Logged before any model call so the warning survives a run that fails later
  if (conventionsCoverage.status === "truncated" && !conventionsCoverage.fullCopyChannel) {
    logger.warn("conventions file truncated with no full copy in context", {
      conventionsFile: config.conventionsFile,
      conventionsCharacters: conventionsCoverage.totalCharacters,
      conventionsCharacterCap: conventionsCoverage.characterCap,
    })
  }

  // When the conventions section truncated but priority docs read the full
  // file, suppress the truncated head — the full copy in the priority-docs
  // section is strictly better, and rendering both spends the whole
  // conventions budget on a duplicate.
  const conventionsReadInFullByPriorityDocs =
    conventionsCoverage.status === "truncated" &&
    conventionsCoverage.fullCopyChannel === "priority-docs"

  if (conventionsReadInFullByPriorityDocs) {
    logger.info(
      "conventions file read in full by priority-doc channel — suppressing truncated conventions section to avoid duplication",
      {
        conventionsFile: config.conventionsFile,
        conventionsCharacters: conventionsCoverage.totalCharacters,
        conventionsCharacterCap: conventionsCoverage.characterCap,
      },
    )
  }

  // In that case the section holds one line that points the model to the full
  // copy. The section still names the conventions file, and the priority-doc
  // copy has the same path once normalized, so a finding on the file is
  // accepted whichever spelling the model quotes.
  const conventionsForPrompt = conventionsReadInFullByPriorityDocs
    ? "(conventions file included in full as priority documentation below — ground convention findings in that copy)"
    : conventions

  // The prompt has one section for both kinds of doc
  const relatedDocs = [...priorityDocFiles, ...mentionMatchedDocs]

  // A PR can change the conventions file while diff exclusion removes it from
  // the review. The excluded-files note then tells the model the file's
  // content was not shown, though the conventions section still sends it as
  // the rubric. Leaving its path out here drops findings on it like findings
  // on any other excluded file. Without this check, those findings would post.
  const acceptsConventionsFindings =
    conventions !== null && !diffExcludedPathSet.has(posix.normalize(config.conventionsFile))

  // The paths the diff headers print, the file blocks' paths, and the
  // conventions section's. They go in as written: filterUnknownFileFindings
  // normalizes both sides with normalizeWorkspacePath, which also strips a
  // leading or trailing "/" that posix.normalize keeps.
  const promptFilePaths = [
    ...changedPaths,
    ...deletedPaths,
    ...changedFiles.map((file) => file.path),
    ...relatedFiles.map((file) => file.path),
    ...relatedDocs.map((file) => file.path),
    ...(acceptsConventionsFindings ? [config.conventionsFile] : []),
  ]

  // The job summary's account of the context
  const summaryContext = {
    conventionsFile: config.conventionsFile,
    conventionsCoverage,
    changedFilePaths: changedFiles.map((file) => file.path),
    relatedFilePaths: relatedFiles.map((file) => file.path),
    relatedFilesExcludedPaths,
    priorityDocPaths: priorityDocFiles.map((file) => file.path),
    priorityDocsInContextPaths: findInContextPriorityDocs({
      priorityDocs: reviewablePriorityDocs,
      priorityDocsInContext: pathsSentInFullElsewhere,
    }),
    priorityDocsAbsentPaths: findAbsentPriorityDocs({
      priorityDocs: reviewablePriorityDocs,
      priorityDocsInContext: pathsSentInFullElsewhere,
      priorityDocsRead: priorityDocFiles,
    }),
    mentionMatchedDocPaths: mentionMatchedDocs.map((file) => file.path),
    docsExcludedPaths,
    tokenBudgetTotal: config.contextBudgetTokens,
    tokenBudgetUsedByDiff: diffTokens,
    tokenBudgetPriorityDocFloor: priorityDocReservedTokens,
    tokenBudgetRemainingForDocs: mentionMatchedDocsBudgetTokens,
  }

  logger.info("context sent to model", {
    conventionsFile: describeConventionsContext({
      conventionsFile: config.conventionsFile,
      conventionsFound: conventions !== null,
      conventionsReadInFullByPriorityDocs,
    }),
    changedFilesCount: changedFiles.length,
    changedFilePaths: summaryContext.changedFilePaths.join(", "),
    relatedFilesCount: relatedFiles.length,
    relatedFilePaths: summaryContext.relatedFilePaths.join(", ") || "none",
    relatedFilesExcludedCount: relatedFilesExcludedPaths.length,
    relatedFilesExcludedPaths: relatedFilesExcludedPaths.join(", ") || "none",
    priorityDocsReadCount: priorityDocFiles.length,
    priorityDocPaths: summaryContext.priorityDocPaths.join(", ") || "none",
    mentionMatchedDocsCount: mentionMatchedDocs.length,
    mentionMatchedDocPaths: summaryContext.mentionMatchedDocPaths.join(", ") || "none",
    docsExcludedCount: docsExcludedPaths.length,
    docsExcludedPaths: docsExcludedPaths.join(", ") || "none",
    tokenBudgetTotal: summaryContext.tokenBudgetTotal,
    tokenBudgetUsedByDiff: summaryContext.tokenBudgetUsedByDiff,
    tokenBudgetPriorityDocFloor: summaryContext.tokenBudgetPriorityDocFloor,
    tokenBudgetRemainingForDocs: summaryContext.tokenBudgetRemainingForDocs,
  })

  const contextNotes = buildContextNotes({
    priorityDocs: reviewablePriorityDocs,
    priorityDocsInContext: pathsSentInFullElsewhere,
    priorityDocsRead: priorityDocFiles,
    relatedFilesExcludedPaths,
    docsExcludedPaths,
    diffExcludedFiles: excludedDiffFiles,
  })

  return {
    // The prompt input that is the same for every review phase
    promptContext: {
      conventions: conventionsForPrompt,
      conventionsFile: config.conventionsFile,
      conventionsBudgetTokens: config.conventionsBudgetTokens,
      changedFiles,
      relatedFiles,
      relatedDocs,
    },
    // Every path the model can see. A finding on any other path is dropped
    promptFilePaths,
    // Lines for the status comment on what the context did and did not carry
    contextNotes,
    // PR-facing line when the conventions file was truncated; null otherwise
    conventionsNote,
    summaryContext,
  }
}

/** Runs everything after PR-context resolution, from the diff fetch through
 *  the status comment. orchestrate brackets it with the check-run lifecycle. */
const runReviewPipeline = async (
  {
    deps,
    prContext,
  }: {
    deps: OrchestrateDeps
    prContext: PrContext
  },
  logger: Logger,
): Promise<OrchestrateResult> => {
  const { config, pullRequestSettings, githubClient, contextReader, generateFindings } = deps
  const pullRequestSettingsNote = renderPullRequestSettingsNote(pullRequestSettings)

  const postSkipReview = async ({
    reason,
    detail,
  }: {
    reason: string
    detail?: string | undefined
  }): Promise<OrchestrateResult> => {
    const body = buildSkipBody({ reason, detail, pullRequestSettingsNote })
    const { url } = await githubClient.submitReview({
      prNumber: prContext.prNumber,
      commitId: prContext.headSha,
      body,
    })
    logger.info("posted skip review", { reason, reviewUrl: url })
    return { ...SKIPPED_RESULT_BASE, reviewUrl: url, skippedReason: reason }
  }

  // The review is skipped, because one with the workflow's settings would cost
  // money and nobody asked for it
  if (pullRequestSettings.status === "invalid") {
    return postSkipReview({
      reason: "the settings in a comment on this PR can't be used",
      detail: renderInvalidSettingsDetail(pullRequestSettings),
    })
  }

  const diffResult = await githubClient.fetchDiff({
    prNumber: prContext.prNumber,
  })

  if (diffResult.kind === "too_large") {
    return postSkipReview({ reason: "diff exceeds GitHub's diff API limits" })
  }

  // parse-diff keeps git's escapes in quoted paths. Decoding them once here
  // gives every later step, from exclusion to inline comments, the real path.
  const { files, rejectedPaths } = decodeQuotedFilePaths(parseDiff(diffResult.diff), logger)

  if (files.length === 0) {
    return postSkipReview({ reason: "empty diff" })
  }

  // Diff-excluded files, such as generated artifacts, leave the review before
  // the budget check, so one oversized artifact cannot starve the reviewable
  // rest of the PR
  const gitAttributesContent = config.respectLinguistGenerated
    ? await contextReader.readGitAttributes()
    : null
  const exclusionMatcher = createExclusionMatcher(
    { ...config.diffExcludePaths, gitAttributesContent },
    logger,
  )

  // Each excluded entry is a summary rather than a parse-diff file. Its path is
  // the new path, or the old path for a deleted file, already posix-normalized
  // with no leading "/". Its source names the rule that excluded it.
  const { kept: reviewableFiles, excluded: excludedDiffFiles } = partitionExcludedFiles({
    files,
    matcher: exclusionMatcher,
  })

  if (excludedDiffFiles.length > 0) {
    logger.info("changed files excluded from the review diff", {
      excludedCount: excludedDiffFiles.length,
      excludedPaths: excludedDiffFiles.map((file) => `${file.path} (${file.source})`).join(", "),
    })
  }

  if (reviewableFiles.length === 0) {
    // Reason names the layers that actually excluded (an operator on default
    // inputs never set diff_exclude_paths); the body names every file.
    return postSkipReview({
      reason: `all ${excludedDiffFiles.length} changed file(s) excluded from review (${summarizeExclusionSources(excludedDiffFiles)})`,
      detail: excludedDiffFiles
        .map((file) => `- ${renderCodeSpan(file.path)} (${describeExcludedFile(file)})`)
        .join("\n"),
    })
  }

  // The excluded-files trailer sits inside the annotated diff string, so its
  // few tokens count against the diff budget
  const excludedFilesNote = renderExcludedFilesNote(excludedDiffFiles)
  const annotatedDiff = excludedFilesNote
    ? `${annotateDiff(reviewableFiles)}\n\n${excludedFilesNote}`
    : annotateDiff(reviewableFiles)
  const diffTokens = estimateTokens(annotatedDiff)

  const diffTokenLimit = Math.floor(config.contextBudgetTokens * DIFF_BUDGET_LIMIT_RATIO)

  if (diffTokens > diffTokenLimit) {
    return postSkipReview({
      reason: `diff too large for context budget (${diffTokens} tokens, limit ${diffTokenLimit} of ${config.contextBudgetTokens})`,
      detail: renderDiffBudgetAdvice({ reviewableFiles, diffTokens, pullRequestSettings }),
    })
  }

  // A rejected path keeps git's escapes, and any raw line break in it is
  // escaped too, so it names no file GitHub knows. GitHub fails the whole
  // review when one inline comment names such a path, so the file gets no
  // commentable lines and its findings post as standalone comments.
  const diffCommentableByPath = computeCommentableLines(reviewableFiles)
  const commentableByPath = new Map(
    Array.from(diffCommentableByPath).filter(([path]) => !rejectedPaths.has(path)),
  )

  for (const path of diffCommentableByPath.keys()) {
    if (rejectedPaths.has(path)) {
      logger.debug("file left out of inline comments because its diff path was rejected", {
        path,
      })
    }
  }

  const { promptContext, promptFilePaths, contextNotes, conventionsNote, summaryContext } =
    await assembleReviewContext(
      { config, contextReader, reviewableFiles, excludedDiffFiles, diffTokens },
      logger,
    )

  // Prior bot comments go into the prompt with the maintainers' replies, so the
  // model sees what is already posted or settled. The duplicate check further down
  // reads the anchors instead, which cover the comments the cap leaves out too
  const inlineState = await fetchInlineCommentState(
    { githubClient, prNumber: prContext.prNumber },
    logger,
  )
  const issueState = await fetchIssueCommentState(
    { githubClient, prNumber: prContext.prNumber },
    logger,
  )
  const priorBotComments = selectPriorBotComments(
    [...inlineState.comments, ...issueState.findingComments],
    logger,
  )

  // Each phase makes one model call, and the stages run in order
  const runPhase: RunPhase = ({ phase, priorFindings }) => {
    return generateFindings({
      prContext,
      phase,
      ...promptContext,
      annotatedDiff,
      priorFindings,
      priorBotComments,
    })
  }
  const phaseOutcomes = await runStages(
    { stages: resolveStages(config.phases), runPhase, remainingReviewMs: deps.remainingReviewMs },
    logger,
  )
  const completedPhases = phaseOutcomes.filter((outcome) => outcome.status === "completed")
  const phases = phaseOutcomes.map(describePhaseOutcome)

  // Only a phase that failed on the deadline lost coverage
  const coverageLostToReviewDeadline = phaseOutcomes.some(
    (outcome) => outcome.status === "failed" && outcome.deadlineExceeded,
  )
  const modelUsed = [...new Set(completedPhases.map((outcome) => outcome.result.modelUsed))].join(
    ", ",
  )
  const attempts = phaseOutcomes.flatMap(phaseAttempts)
  logger.info("review phases finished", {
    completed: completedPhases.map((outcome) => outcome.phase.id),
    incomplete: incompletePhaseIds(phases),
  })

  // Each phase drops non-findings and findings on files the model never saw,
  // then cross-phase duplicates collapse. All of it runs before selection so
  // cap slots aren't wasted
  const filterFindingFiles = (findings: Finding[]): UnknownFileFilterResult => {
    return filterUnknownFileFindings({
      findings,
      knownPaths: promptFilePaths,
      excludedPaths: excludedDiffFiles.map((file) => file.path),
    })
  }
  const filteredPhases = completedPhases.map((outcome) => {
    return filterPhaseFindings({ outcome, filterFindingFiles }, logger)
  })
  const totalFromModel = sumBy(completedPhases, (outcome) => outcome.result.review.findings.length)
  const droppedAsNonFinding = sumBy(filteredPhases, (filtered) => filtered.droppedAsNonFinding)
  const droppedAsUnknownFile = sumBy(filteredPhases, (filtered) => filtered.droppedAsUnknownFile)
  const droppedAsExcludedFile = sumBy(filteredPhases, (filtered) => filtered.droppedAsExcludedFile)
  const { findings: realFindings, duplicatesAcrossPhases } = mergePhaseFindings(
    filteredPhases.map((filtered) => filtered.findings),
  )
  logger.info("per-phase finding filters applied to model output", {
    totalFromModel,
    kept: realFindings.length,
    droppedAsNonFinding,
    droppedAsUnknownFile,
    droppedAsExcludedFile,
    duplicatesAcrossPhases,
  })

  // Cross-run dedup drops findings the bot already posted. A first run needs no
  // special case because it simply finds no anchors. The anchors come from the
  // bot's inline comments (live positions) and its finding issue comments
  // (anchor lines). Dedup runs before the cap so duplicates don't consume slots.
  const existingAnchors = [...inlineState.anchors, ...issueState.anchors]
  const newFindings: AttributedFinding[] = []
  const dedupCounts = { positional: 0, content: 0, title: 0 }
  for (const finding of realFindings) {
    const duplicateMatch = findDuplicateMatch(finding, existingAnchors)

    if (duplicateMatch) {
      const { tier, anchor: duplicateOf } = duplicateMatch
      dedupCounts[tier]++

      // Logged for every tier, because nothing else in the default log names a fix
      // that did not work. The prompt lets the model report a finding again when
      // its reply says "fixed" but the defect is still there, and this check then
      // drops it as already posted
      logger.info(`${tier}-tier dedup suppressed finding`, {
        file: finding.file,
        line: finding.line,
        category: finding.category,
        title: finding.title,
        duplicateOf,
      })
    } else {
      newFindings.push(finding)
    }
  }

  logger.info("cross-run dedup against prior bot comments", {
    statusCommentFound: issueState.statusCommentExists,
    existingAnchorCount: existingAnchors.length,
    priorBotCommentCount: priorBotComments.length,
    findingsAfterFilter: realFindings.length,
    findingsSurvivedDedup: newFindings.length,
    droppedByPositional: dedupCounts.positional,
    droppedByContent: dedupCounts.content,
    droppedByTitle: dedupCounts.title,
  })

  const { selected, droppedBelowThreshold, droppedAsOverlapping, droppedByCap } = selectFindings({
    findings: newFindings,
    severityThreshold: config.severityThreshold,
    maxFindings: config.maxFindings,
  })

  logger.info("findings selected for posting", {
    selected: selected.length,
    droppedBelowThreshold,
    droppedAsOverlapping,
    droppedByCap: droppedByCap.length,
  })

  // Findings post in two ways, and all narration lives in the status comment.
  // - Anchorable findings batch into one review with an invisible marker body,
  //   which makes one notification and a bare "reviewed" timeline event.
  // - The rest post as individual issue comments, so every new finding is a
  //   visible event.
  // Unposted findings carry no anchor and re-report next run.
  const { comments, standaloneFindings: unanchoredFindings } = mapFindingsToReview({
    findings: selected,
    commentableByPath,
  })

  // mapFindingsToReview returns the same finding objects it was given, so an
  // identity check separates the anchored findings from the unanchored ones
  const inlineFindings = selected.filter((finding) => !unanchoredFindings.includes(finding))

  const inlineOutcome = await postInlineFindings(
    {
      githubClient,
      prNumber: prContext.prNumber,
      commitId: prContext.headSha,
      comments,
      inlineFindings,
    },
    logger,
  )

  // The unknown-file filter keeps a finding whose path matches a changed file
  // only after normalizing, such as `./a\rb.ts`. The rejected-path check
  // compares normalized paths too, so such a finding still gets its note.
  const normalizedRejectedPaths = new Set(Array.from(rejectedPaths, normalizeWorkspacePath))

  // Beyond-diff findings and findings on a rejected diff path, plus every
  // in-diff finding when GitHub rejected the inline review, since one bad
  // anchor fails the whole review. Each keeps a location note that matches
  // where it sits.
  const issueCommentPosts = [
    ...unanchoredFindings.map((finding) => ({
      finding,
      body: normalizedRejectedPaths.has(normalizeWorkspacePath(finding.file))
        ? renderRejectedPathFinding(finding)
        : renderBeyondDiffFinding(finding),
    })),
    ...inlineOutcome.rerouted.map((finding) => ({ finding, body: renderReroutedFinding(finding) })),
  ]

  // Each finding posts as its own issue comment. A failed post is logged and
  // skipped without stopping the loop, so the list is appended in place and
  // holds only the posts that landed
  const postedAsIssueComments: AttributedFinding[] = []
  for (const { finding, body } of issueCommentPosts) {
    try {
      await githubClient.postIssueComment({ prNumber: prContext.prNumber, body })
      postedAsIssueComments.push(finding)
    } catch (postError) {
      logger.warn("failed to post finding as an issue comment — it will re-report next run", {
        error: describeError(postError),
        file: finding.file,
        line: finding.line,
      })
    }
  }

  if (postedAsIssueComments.length > 0) {
    logger.info("findings posted as issue comments", {
      count: postedAsIssueComments.length,
      locations: postedAsIssueComments.map((finding) => `${finding.file}:${finding.line}`),
    })
  }

  // The status comment is the always-updated run receipt. Counts report
  // what actually landed; unposted findings self-heal next run and the
  // comment says so rather than claiming they were posted.
  const postedCount = inlineOutcome.postedCount + postedAsIssueComments.length
  const statusBody = buildStatusComment({
    sha: prContext.headSha,
    isFirstRun: !issueState.statusCommentExists,
    postedCount,
    unpostedCount: selected.length - postedCount,
    // Anchors are coalesced because fail-open reposts can leave two anchors for
    // one finding, and the tracked count reports findings, not comment anchors.
    totalCount: coalesceAnchors(existingAnchors).length + postedCount,
    droppedByCap,
    model: modelUsed,
    contextNotes,
    ...(conventionsNote && { conventionsNote }),
    pullRequestSettingsNote,
    incompletePhases: incompletePhaseIds(phases),
    reviewDeadlineExceeded: coverageLostToReviewDeadline,
  })
  try {
    await githubClient.upsertSummaryComment({
      prNumber: prContext.prNumber,
      body: statusBody,
      anchor: STATUS_ANCHOR,
    })
  } catch (statusError) {
    logger.warn("failed to upsert status comment", {
      error: describeError(statusError),
    })
  }

  const reviewSummaryMarkdown = renderReviewSummary({
    prContext,
    ...summaryContext,
    phasesCompleted: completedPhases.map((outcome) => outcome.phase.id),
    phasesIncomplete: incompletePhaseIds(phases),
    reviewDeadlineExceeded: coverageLostToReviewDeadline,
    totalFromModel,
    droppedAsNonFinding,
    droppedAsUnknownFile,
    droppedAsExcludedFile,
    duplicatesAcrossPhases,
    duplicatesRemoved: realFindings.length - newFindings.length,
    droppedBelowThreshold,
    droppedAsOverlapping,
    droppedByCap: droppedByCap.length,
    posted: postedCount,
  })

  const costSummaryMarkdown = renderCostSummary({ attempts, modelUsed })

  return {
    findingsCount: postedCount,
    reviewUrl: inlineOutcome.url,
    modelUsed,
    skippedReason: "",
    phases,
    reviewSummaryMarkdown,
    costSummaryMarkdown,
    conventionsNote,
  }
}

/** Runs the full review pipeline — PR-context resolution through review posting —
 *  with all I/O injected through deps so the pipeline is fully testable.
 *  Brackets the pipeline with the branded check run: created once the head
 *  SHA is known, completed with the outcome (or `failure` on a thrown
 *  pipeline error, which still propagates). */
export const orchestrate = async (
  deps: OrchestrateDeps,
  logger: Logger,
): Promise<OrchestrateResult> => {
  const { config, resolvedEvent, githubClient } = deps

  // Some values can come from a comment on the PR. The message stays as it is,
  // because log searches depend on it
  logger.info("review settings from action inputs", {
    model: config.model,
    fallbackModel: config.fallbackModel,
    phases: config.phases,
    reviewTimeoutSeconds: config.reviewTimeoutSeconds,
    severityThreshold: config.severityThreshold,
    maxFindings: config.maxFindings ?? "uncapped",
    traceRelatedFiles: config.traceRelatedFiles,
    maxRelatedFiles: config.maxRelatedFiles,
    maxRelatedDocs: config.maxRelatedDocs,
    maxScanFiles: config.maxScanFiles,
    maxScanBytes: config.maxScanBytes,
    priorityDocs: config.priorityDocs,
    excludePaths: config.excludePaths.length > 0 ? config.excludePaths : "none",
    diffExcludePaths: config.diffExcludePaths,
    respectLinguistGenerated: config.respectLinguistGenerated,
    contextBudgetTokens: config.contextBudgetTokens,
    conventionsFile: config.conventionsFile,
    costSummary: config.costSummary,
  })

  if (resolvedEvent.kind === "not_a_pr") {
    logger.info("not a PR event — skipping", { reason: resolvedEvent.reason })
    return {
      ...SKIPPED_RESULT_BASE,
      reviewUrl: "",
      skippedReason: resolvedEvent.reason,
    }
  }

  const prContext: PrContext =
    resolvedEvent.kind === "complete"
      ? resolvedEvent.context
      : await githubClient.fetchPullRequest({
          prNumber: resolvedEvent.prNumber,
        })

  // The branded check run opens once the head SHA is known
  const checkRun = await createCheckRunSafely({ githubClient, headSha: prContext.headSha }, logger)

  // A cancelled job stops the container before the completions below run,
  // which would leave the check in progress forever — the registered
  // cleanup closes it as `cancelled` inside the runner's stop-grace window.
  // Registered only when a check run exists (creation can fail) and the
  // caller wired signal handling (the dep is optional)
  const unregisterCancellationCleanup =
    checkRun && deps.registerCancellationCleanup
      ? deps.registerCancellationCleanup(() => {
          return completeCheckRunSafely(
            {
              githubClient,
              checkRun,
              conclusion: "cancelled",
              output: {
                title: "Cancelled — review did not finish",
                summary:
                  "The workflow run was cancelled before the review completed — a job timeout, or a newer run superseding this one.",
              },
            },
            logger,
          )
        })
      : null

  try {
    const result = await runReviewPipeline({ deps, prContext }, logger)
    const completion = resolveCheckRunCompletion({
      result,
      costSummaryMarkdown: config.costSummary ? result.costSummaryMarkdown : null,
    })
    await completeCheckRunSafely({ githubClient, checkRun, ...completion }, logger)
    // Unregistered only after the terminal update settles — a signal during
    // the request must still find the cleanup registered, or the check could
    // stay in progress forever
    unregisterCancellationCleanup?.()
    return result
  } catch (pipelineError) {
    await completeCheckRunSafely(
      {
        githubClient,
        checkRun,
        conclusion: "failure",
        output: {
          title: "Error — review did not complete",
          summary: describePipelineFailure({
            pipelineError,
            includeCostSummary: config.costSummary,
          }),
        },
      },
      logger,
    )
    // Same ordering as the success path: unregister only after the terminal
    // update settles
    unregisterCancellationCleanup?.()
    throw pipelineError
  }
}

/** Builds one review phase's prompt and sends it to OpenRouter with no tool
 *  calls. The stage dispatcher calls the returned function once per phase.
 *  Create one per review: its phases share a delimiter suffix and a session. */
export const createPromptedGenerateFindings = (
  {
    openrouterClient,
    model,
    fallbackModel,
  }: {
    openrouterClient: OpenRouterClient
    model: string
    fallbackModel: string | null
  },
  logger: Logger,
): GenerateFindings => {
  // Drawn once, because a suffix that changed between phases would change the
  // text the provider is meant to read from cache
  const sharedDelimiterNonce = generateDelimiterNonce()
  const sessionId = randomUUID()
  const systemPrompt = buildSystemPrompt()

  return async ({ phase, priorFindings, ...sharedContext }) => {
    const userPrompt = buildUserPrompt({
      ...sharedContext,
      delimiterNonce: sharedDelimiterNonce,
    })

    // Phases of one stage call the same model at the same time, so the phase
    // prop is what tells their log lines apart
    const phaseLogger = logger.child({ phase: phase.id })

    if (!phase.pass) {
      phaseLogger.info("requesting review", { model, fallbackModel })
      return openrouterClient.requestReview(
        { systemPrompt, userPrompt, model, fallbackModel },
        phaseLogger,
      )
    }

    const passMessage = buildPassMessage({
      prContext: sharedContext.prContext,
      priorFindings,
      pass: phase.pass,
      delimiterNonce: generateDelimiterNonce(),
    })

    phaseLogger.info("requesting review", { model, fallbackModel, sessionId })
    return openrouterClient.requestReview(
      { systemPrompt, userPrompt, splitPhase: { passMessage, sessionId }, model, fallbackModel },
      phaseLogger,
    )
  }
}
