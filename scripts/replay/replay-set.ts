import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseConfig, type ActionConfig } from "../../src/config.js"
import { describeError, type Logger } from "../../src/logger.js"
import { resolveSeverityThreshold } from "../../src/review/finding.js"
import { resolveStages } from "../../src/review/phases.js"
import { assertComparable, type ReplayRun } from "./compare-results.js"
import type { ReplayedCase } from "./replay-case.js"
import type {
  CaseFile,
  CaseResult,
  Configuration,
  ReviewCase,
  ReviewInputs,
} from "./replay-files.js"

/** Under `parallel` each case makes three model calls at once, so four cases
 *  keep twelve in flight, about what a busy day of reviews does. */
const CONCURRENT_CASES = 4

const toActionConfig = (inputs: ReviewInputs, openrouterApiKey: string): ActionConfig => {
  const config = parseConfig({
    // The engine's config requires a token; a replay never sends it anywhere
    githubToken: "unused",
    openrouterApiKey,
    prNumberOverride: "",
    model: inputs.model ?? "",
    fallbackModel: inputs.fallbackModel ?? "",
    requestTimeoutSeconds: inputs.requestTimeoutSeconds ?? "",
    reviewTimeoutSeconds: inputs.reviewTimeoutSeconds ?? "",
    maxFindings: inputs.maxFindings ?? "",
    severityThreshold: inputs.severityThreshold ?? "",
    conventionsFile: inputs.conventionsFile ?? "",
    conventionsBudgetTokens: inputs.conventionsBudgetTokens ?? "",
    phases: inputs.phases ?? "",
    contextBudgetTokens: inputs.contextBudgetTokens ?? "",
    traceRelatedFiles: inputs.traceRelatedFiles,
    maxScanFiles: inputs.maxScanFiles ?? "",
    maxScanBytes: inputs.maxScanBytes ?? "",
    maxRelatedFiles: inputs.maxRelatedFiles ?? "",
    maxRelatedDocs: inputs.maxRelatedDocs ?? "",
    // Empty turns priority docs off, so an unset input takes action.yml's default
    priorityDocs: inputs.priorityDocs ?? "README.md",
    excludePaths: inputs.excludePaths ?? "",
    diffExcludePaths: inputs.diffExcludePaths ?? "",
    respectLinguistGenerated: inputs.respectLinguistGenerated,
    costSummary: inputs.costSummary,
  })

  // parseConfig checks these two for shape only
  resolveStages(config.phases)
  resolveSeverityThreshold(config.severityThreshold)
  return config
}

const hashCase = (reviewCase: ReviewCase): string => {
  return createHash("sha256").update(JSON.stringify(reviewCase)).digest("hex")
}

const sumRecordedCost = (attempts: CaseResult["attempts"]): number => {
  return attempts.reduce((sum, { costUsd }) => sum + (costUsd ?? 0), 0)
}

export type ReplaySetResult = {
  runs: ReplayRun[]
  /** Reviews left when the recorded cost reached the limit: one per case and
   *  configuration. */
  notStartedCount: number
}

/** Replays every case under every configuration and saves each result as its
 *  review ends, in its own file, so a stopped run keeps every finished review.
 *  All configurations of a case run before the next case. At the cost limit a
 *  case that has started still runs all of them, so its results pair up. */
export const replaySet = async (
  {
    caseFile,
    configurations,
    openrouterApiKey,
    engineCommit,
    engineTree,
    maxCostUsd,
    savedResults,
    outputFolder,
    runCase,
  }: {
    caseFile: CaseFile
    configurations: readonly Configuration[]
    openrouterApiKey: string
    engineCommit: string
    engineTree: string
    maxCostUsd: number
    /** Results of earlier runs this set will be compared with. */
    savedResults: readonly CaseResult[]
    outputFolder: string
    runCase: (
      params: { reviewCase: ReviewCase; config: ActionConfig },
      logger: Logger,
    ) => Promise<ReplayedCase>
  },
  logger: Logger,
): Promise<ReplaySetResult> => {
  // Node refuses a header with a line break and quotes the whole header in its
  // error, which would put the key into the saved results
  if (/\s/.test(openrouterApiKey)) {
    throw new Error("the OpenRouter key must not contain spaces or line breaks")
  }

  if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0) {
    throw new Error("the cost limit must be a positive number of dollars")
  }

  const plannedRuns = configurations.map((configuration, configurationIndex) => {
    const runNumber = configurations
      .slice(0, configurationIndex + 1)
      .filter(({ name }) => name === configuration.name).length
    const inputs = { ...caseFile.inputs, ...configuration.inputs }
    const results: CaseResult[] = []
    return {
      configuration: configuration.name,
      inputs,
      // Parsed before any model call, so a wrong input costs nothing
      config: toActionConfig(inputs, openrouterApiKey),
      folder: join(outputFolder, `${configuration.name}-run-${runNumber}`),
      results,
    }
  })
  // Each review carries the origin its saved result will state, so what is
  // checked before the first model call is what gets saved
  const plannedReviews = caseFile.cases.flatMap((reviewCase) => {
    const caseHash = hashCase(reviewCase)
    return plannedRuns.map((plannedRun) => {
      const { configuration, inputs } = plannedRun
      return {
        reviewCase,
        plannedRun,
        origin: {
          configuration,
          inputs,
          engineCommit,
          engineTree,
          caseId: reviewCase.id,
          caseHash,
        },
      }
    })
  })
  assertComparable([...savedResults, ...plannedReviews.map(({ origin }) => origin)])

  // Not recursive, so an existing folder fails here: it holds a paid run, and a
  // second run into it would leave results of both that read back as one run
  for (const { folder } of plannedRuns) mkdirSync(folder)

  // Shared by the workers below: one queue, one running total
  const reviewQueue = plannedReviews.values()
  const startedCaseIds = new Set<string>()
  let recordedCostUsd = 0
  let notStartedCount = 0

  const runQueuedReviews = async (): Promise<void> => {
    for (const { reviewCase, plannedRun, origin } of reviewQueue) {
      // A case that has started finishes its other configurations, so every saved
      // case can be compared
      if (recordedCostUsd >= maxCostUsd && !startedCaseIds.has(reviewCase.id)) {
        notStartedCount += 1
        continue
      }
      startedCaseIds.add(reviewCase.id)

      const { configuration, config, folder, results } = plannedRun
      const caseLogger = logger.child({ configuration, case: reviewCase.id })
      const runCaseSafely = async (): Promise<ReplayedCase> => {
        try {
          return await runCase({ reviewCase, config }, caseLogger)
        } catch (error) {
          caseLogger.error("case could not be replayed", { error: describeError(error) })
          return {
            outcome: { status: "failed", error: describeError(error) },
            findings: [],
            unidentifiedCommentCount: 0,
            attempts: [],
            durationMs: 0,
          }
        }
      }
      const result: CaseResult = { ...origin, ...(await runCaseSafely()) }

      results.push(result)
      recordedCostUsd += sumRecordedCost(result.attempts)
      writeFileSync(join(folder, `${reviewCase.id}.json`), `${JSON.stringify(result, null, 2)}\n`)
      caseLogger.info("case replayed", {
        outcome: result.outcome.status,
        findingsCount: result.findings.length,
        recordedCostUsd,
      })
    }
  }
  await Promise.all(Array.from({ length: CONCURRENT_CASES }, runQueuedReviews))

  if (notStartedCount > 0) {
    logger.warn("cost limit reached; remaining reviews not started", {
      maxCostUsd,
      recordedCostUsd,
      notStartedCount,
    })
  }

  return {
    runs: plannedRuns.map(({ configuration, results }) => ({
      configuration,
      results: results.toSorted((left, right) => left.caseId.localeCompare(right.caseId)),
    })),
    notStartedCount,
  }
}
