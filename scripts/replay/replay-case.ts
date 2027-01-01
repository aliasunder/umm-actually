import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import type { ActionConfig } from "../../src/config.js"
import { createContextReader } from "../../src/context/workspace.js"
import type { GithubClient } from "../../src/github/client.js"
import { describeError, type Logger } from "../../src/logger.js"
import { ReviewRequestError, type StructuredReviewResult } from "../../src/openrouter/client.js"
import { orchestrate, type GenerateFindings } from "../../src/orchestrate.js"
import { extractAnchors } from "../../src/review/comment-mapping.js"
import type { Finding } from "../../src/review/finding.js"
import { resolveStages } from "../../src/review/phases.js"
import type { CaseResult, ReplayedAttempt, ReplayedFinding, ReviewCase } from "./replay-files.js"

const runFile = promisify(execFile)

/** Room for the largest diff of a case set; Node's 1 MiB default is too small. */
const MAX_GIT_OUTPUT_BYTES = 256 * 1024 * 1024

/** Runs git without the user's or the system's configuration, which could
 *  change the diff the engine reads. Git reads its attributes file from a
 *  default place, so that one is switched off by name. */
const ISOLATED_GIT_COMMAND = [
  "GIT_CONFIG_GLOBAL=/dev/null",
  "GIT_CONFIG_NOSYSTEM=1",
  "git",
  "-c",
  "core.attributesFile=/dev/null",
]

/** Checks the reviewed commit out into `workspaceRoot` and returns the pull
 *  request's diff. Reads a public repository without credentials. */
const checkOutCase = async ({
  reviewCase,
  workspaceRoot,
}: {
  reviewCase: ReviewCase
  workspaceRoot: string
}): Promise<string> => {
  const { repositoryUrl, headSha, baseSha } = reviewCase
  const runGit = async (...gitArguments: string[]): Promise<string> => {
    // The folder is named outright, because git exports GIT_DIR to hooks and
    // `rebase --exec` in a linked worktree, and the checkout would then move
    // that HEAD
    const folderOptions = ["-C", workspaceRoot, "--git-dir=.git", "--work-tree=."]
    const { stdout } = await runFile(
      "env",
      [...ISOLATED_GIT_COMMAND, ...folderOptions, ...gitArguments],
      { maxBuffer: MAX_GIT_OUTPUT_BYTES },
    )
    return stdout
  }

  await runGit("init", "--quiet")
  await runGit("fetch", "--quiet", "--depth=1", repositoryUrl, headSha, baseSha)
  await runGit("checkout", "--quiet", "--detach", headSha)
  return runGit("diff", "--no-color", "--no-ext-diff", "--no-textconv", baseSha, headSha)
}

type PostedComment = { body: string; inline: boolean }

/** A GitHub client that posts nothing. It serves the diff, reports an empty
 *  pull request, and keeps the finding comments the engine would have posted. */
const createRecordingGithubClient = (
  diff: string,
): { githubClient: GithubClient; postedComments: PostedComment[] } => {
  // Appended in place: the engine hands comments over one call at a time
  const postedComments: PostedComment[] = []
  const url = ""

  return {
    postedComments,
    githubClient: {
      // The resolved event carries everything this would return
      fetchPullRequest: async () => {
        throw new Error("a replay reads its pull request from the case, never from GitHub")
      },
      fetchDiff: async () => ({ kind: "ok", diff }),
      submitReview: async () => ({ url }),
      postFindingsReview: async ({ comments }) => {
        postedComments.push(...comments.map(({ body }) => ({ body, inline: true })))
        return { kind: "ok", url }
      },
      postIssueComment: async ({ body }) => {
        postedComments.push({ body, inline: false })
        return { url }
      },
      fetchBotReviewComments: async () => [],
      fetchBotIssueComments: async () => [],
      fetchUserComments: async () => ({ comments: [], isComplete: true }),
      canWriteToRepository: async () => false,
      upsertSummaryComment: async () => ({ url, created: true }),
      createCheckRun: async () => ({ checkRunId: 1 }),
      updateCheckRun: async () => {},
    },
  }
}

type PhaseReview = { phase: string; result: StructuredReviewResult }

/** Whether the engine rendered this structured finding as this comment. Two
 *  records can share a title and a place, and the engine may have dropped one of
 *  them, so everything the comment shows has to agree. */
const isRenderedAs = (finding: Finding, commentBody: string): boolean => {
  const severityLabel = `${finding.severity.charAt(0).toUpperCase()}${finding.severity.slice(1)}`
  const header = `**${finding.title}**\n${severityLabel} severity · ${finding.category.replaceAll("_", " ")} · ${finding.confidence} confidence`
  return (
    commentBody.startsWith(header) &&
    commentBody.includes(finding.description) &&
    commentBody.includes(`**Failure scenario:** ${finding.failure_scenario}`)
  )
}

/** The structured finding behind a posted comment. `phaseReviews` is in phase
 *  order, so of two equal records the earlier phase's wins, as in the engine's
 *  merge. The path is the anchor's: the engine can rewrite an escaped one. */
const identifyFinding = (
  { body, inline }: PostedComment,
  phaseReviews: readonly PhaseReview[],
): ReplayedFinding | undefined => {
  const [anchor] = extractAnchors([{ body, line: null, originalLine: null }])
  const candidates = phaseReviews.flatMap(({ phase, result }) => {
    return result.review.findings.map((finding) => ({
      phase,
      finding,
      modelUsed: result.modelUsed,
    }))
  })

  if (!anchor) return undefined

  // One review can repeat a text at several lines, which only the anchor tells
  // apart
  const source = candidates.find(({ finding }) => {
    return finding.line === anchor.line && isRenderedAs(finding, body)
  })

  if (!source) return undefined

  const { phase, finding, modelUsed } = source
  return {
    phase,
    modelUsed,
    file: anchor.file,
    line: finding.line,
    category: finding.category,
    severity: finding.severity,
    confidence: finding.confidence,
    title: finding.title,
    description: finding.description,
    failureScenario: finding.failure_scenario,
    inline,
  }
}

export type CreateGenerateFindings = (
  params: { config: ActionConfig; remainingReviewMs: () => number },
  logger: Logger,
) => GenerateFindings

export type ReplayedCase = Pick<
  CaseResult,
  "outcome" | "findings" | "unidentifiedCommentCount" | "attempts" | "durationMs"
>

/** Runs the review engine over one past pull request and returns what it would
 *  have posted. Throws only when the case cannot be checked out. */
export const replayCase = async (
  {
    reviewCase,
    config,
    createGenerateFindings,
  }: {
    reviewCase: ReviewCase
    config: ActionConfig
    createGenerateFindings: CreateGenerateFindings
  },
  logger: Logger,
): Promise<ReplayedCase> => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "umm-actually-replay-"))
  try {
    const diff = await checkOutCase({ reviewCase, workspaceRoot })
    const { githubClient, postedComments } = createRecordingGithubClient(diff)

    const startedAt = performance.now()
    const remainingReviewMs = (): number => {
      return Math.max(0, startedAt + config.reviewTimeoutSeconds * 1000 - performance.now())
    }
    const generateFindings = createGenerateFindings({ config, remainingReviewMs }, logger)

    // Appended in place because parallel phases finish in any order
    const phaseReviews: PhaseReview[] = []
    const attempts: ReplayedAttempt[] = []
    const recordingGenerateFindings: GenerateFindings = async (reviewContext) => {
      const phase = reviewContext.phase.id
      try {
        const result = await generateFindings(reviewContext)
        phaseReviews.push({ phase, result })
        attempts.push(...result.attempts.map((attempt) => ({ ...attempt, phase })))
        return result
      } catch (error) {
        // The failed attempts were billed too
        if (error instanceof ReviewRequestError) {
          attempts.push(...error.attempts.map((attempt) => ({ ...attempt, phase })))
        }
        throw error
      }
    }

    const runEngine = async (): Promise<CaseResult["outcome"]> => {
      try {
        const result = await orchestrate(
          {
            config,
            // A replay takes its settings from the configuration file alone
            pullRequestSettings: { status: "none", unusedCommentUrl: null },
            resolvedEvent: {
              kind: "complete",
              context: {
                prNumber: reviewCase.prNumber,
                title: reviewCase.title,
                body: reviewCase.body,
                headSha: reviewCase.headSha,
                headRef: reviewCase.headRef,
                baseRef: reviewCase.baseRef,
              },
            },
            githubClient,
            contextReader: createContextReader(
              {
                workspaceRoot,
                maxScanFiles: config.maxScanFiles,
                maxScanBytes: config.maxScanBytes,
                relatedFilesMax: config.maxRelatedFiles,
                relatedDocsMax: config.maxRelatedDocs,
                excludePaths: config.excludePaths,
                remainingReviewMs,
              },
              logger,
            ),
            generateFindings: recordingGenerateFindings,
            remainingReviewMs,
          },
          logger,
        )

        if (result.skippedReason) return { status: "skipped", reason: result.skippedReason }

        const failedPhases = result.phases
          .filter((phase) => phase.status === "failed")
          .map((phase) => phase.phase)

        if (failedPhases.length > 0) return { status: "incomplete", failedPhases }
        return { status: "reviewed" }
      } catch (error) {
        logger.error("replayed review failed", { error: describeError(error) })
        return { status: "failed", error: describeError(error) }
      }
    }
    const outcome = await runEngine()

    const phaseOrder = resolveStages(config.phases)
      .flat()
      .map((phase) => phase.id)
    const orderedPhaseReviews = phaseReviews.toSorted((left, right) => {
      return phaseOrder.indexOf(left.phase) - phaseOrder.indexOf(right.phase)
    })
    const findings = postedComments.flatMap((comment) => {
      return identifyFinding(comment, orderedPhaseReviews) ?? []
    })

    return {
      outcome,
      findings,
      unidentifiedCommentCount: postedComments.length - findings.length,
      attempts,
      durationMs: performance.now() - startedAt,
    }
  } finally {
    await rm(workspaceRoot, { recursive: true, force: true })
  }
}
