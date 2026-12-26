/**
 * Dispatch stack for phased reviews:
 *
 *   runStages        — loops over stages in order, threading prior findings
 *     └ runStage     — starts one stage's first phase, then the others together
 *         └ runPhase — caller-provided: one model call for one phase
 *
 * A stage is a group of phases that run at the same time. In `parallel`
 * mode there is one stage with all three phases; in `sequential` mode
 * there are three stages with one phase each (see phases.ts for the
 * layout table).
 */
import { describeError, type Logger } from "../logger.js"
import type { StructuredReviewResult } from "../openrouter/client.js"
import { filterNonFindings } from "./filter-non-findings.js"
import type { Finding } from "./finding.js"
import type { ReviewPhase, ReviewStage } from "./phases.js"

export type PhaseOutcome =
  | { phase: ReviewPhase; status: "completed"; result: StructuredReviewResult }
  | {
      phase: ReviewPhase
      status: "failed"
      error: unknown
      deadlineExceeded?: boolean
    }

export type RunPhase = (params: {
  phase: ReviewPhase
  priorFindings: Finding[]
}) => Promise<StructuredReviewResult>

const describeFailure = (outcome: PhaseOutcome): string => {
  return outcome.status === "failed"
    ? `${outcome.phase.id}: ${describeError(outcome.error)}`
    : `${outcome.phase.id}: completed`
}

/** Thrown when no phase completed. `outcomes` keeps every phase's error so
 *  the caller can still account for the attempts the failed phases billed. */
export class AllPhasesFailedError extends Error {
  readonly outcomes: PhaseOutcome[]

  constructor(outcomes: PhaseOutcome[]) {
    super(`every review phase failed: ${outcomes.map(describeFailure).join("; ")}`)
    this.name = "AllPhasesFailedError"
    this.outcomes = outcomes
  }
}

// The two checks below read ReviewRequestError's flags by property name, not
// instanceof: review/ is a pure layer and may import openrouter/ only as types,
// so the class itself is not available here at runtime.

/** The client marks an auth/credit failure as keyRejected. The key is bad for
 *  every model, so no later stage can succeed either. */
const isKeyRejected = (error: unknown): boolean => {
  return (
    typeof error === "object" &&
    error !== null &&
    "keyRejected" in error &&
    error.keyRejected === true
  )
}

const isDeadlineExceeded = (error: unknown): boolean => {
  return (
    typeof error === "object" &&
    error !== null &&
    "deadlineExceeded" in error &&
    error.deadlineExceeded === true
  )
}

/** Finds each account the model gives of a finding it left out because of a
 *  reply, in the form PRIOR_BOT_COMMENTS_RULE (prompt.ts) asks for. Models often
 *  write the whole analysis as one line, so an entry ends at the next entry as
 *  well as at a line break. */
const LEFT_OUT_PATTERN = /\bleft out:.*?(?=\bleft out:|$)/gim

/** The last entry of a one-line analysis would carry the rest of the analysis
 *  into the log. An entry's own text is seldom longer than this. */
const LEFT_OUT_ENTRY_CHARACTER_CAP = 300

const findLeftOutEntries = (analysis: string): string[] => {
  return Array.from(analysis.matchAll(LEFT_OUT_PATTERN), ([entry]) => {
    return entry.slice(0, LEFT_OUT_ENTRY_CHARACTER_CAP).toWellFormed().trim()
  })
}

/** Runs one phase and reports how it ended. It never rejects, so a failed
 *  phase does not cancel its siblings. */
const settlePhase = async (
  {
    phase,
    priorFindings,
    runPhase,
  }: { phase: ReviewPhase; priorFindings: Finding[]; runPhase: RunPhase },
  logger: Logger,
): Promise<PhaseOutcome> => {
  try {
    const result = await runPhase({ phase, priorFindings })
    logger.info("review phase completed", {
      phase: phase.id,
      modelUsed: result.modelUsed,
      totalAttemptCount: result.attempts.length,
      findingsCount: result.review.findings.length,
    })
    logger.debug("review phase analysis", {
      phase: phase.id,
      analysis: result.review.analysis,
    })

    const leftOutEntries = findLeftOutEntries(result.review.analysis)

    if (leftOutEntries.length > 0) {
      logger.info("findings the model says it left out", {
        phase: phase.id,
        leftOutEntries,
      })
    }

    return { phase, status: "completed", result }
  } catch (error) {
    logger.warn("review phase failed", {
      phase: phase.id,
      error: describeError(error),
    })

    const deadlineExceeded = isDeadlineExceeded(error)

    return {
      phase,
      status: "failed",
      error,
      ...(deadlineExceeded ? { deadlineExceeded } : {}),
    }
  }
}

/** How long a stage's first phase runs alone before the others start.
 *  - A provider caches a prompt once it has read it, so phases that start
 *    together each pay the full price for the text they share.
 *  - 51 of 53 sampled calls had sent their first token within 20 seconds. A
 *    slower one costs the saving, never a finding. */
const CACHE_LEAD_MS = 20_000

/** Resolves once the lead is over or the first phase has ended, whichever comes
 *  first. */
const waitForCacheLead = async (firstOutcome: Promise<PhaseOutcome>): Promise<void> => {
  const lead = Promise.withResolvers<undefined>()
  const leadTimer = setTimeout(() => {
    lead.resolve(undefined)
  }, CACHE_LEAD_MS)

  await Promise.race([firstOutcome, lead.promise]).finally(() => {
    clearTimeout(leadTimer)
  })
}

/** Runs one stage's phases, the later ones together after the first one's
 *  lead. A stage with one phase has nothing to wait for. */
const runStage = async (
  {
    stage,
    priorFindings,
    runPhase,
  }: {
    stage: ReviewStage
    priorFindings: Finding[]
    runPhase: RunPhase
  },
  logger: Logger,
): Promise<PhaseOutcome[]> => {
  const [firstPhase, ...laterPhases] = stage
  const firstOutcome = settlePhase({ phase: firstPhase, priorFindings, runPhase }, logger)

  if (laterPhases.length > 0) await waitForCacheLead(firstOutcome)
  return Promise.all([
    firstOutcome,
    ...laterPhases.map((phase) => settlePhase({ phase, priorFindings, runPhase }, logger)),
  ])
}

const notAttempted = (phase: ReviewPhase): PhaseOutcome => {
  return {
    phase,
    status: "failed",
    error: new Error("not attempted: an earlier phase aborted on an auth/credit error"),
  }
}

/** Non-findings are dropped before threading: a "no bug here" entry in the
 *  prior-findings list could otherwise stop a later phase from reporting the
 *  real defect at that location. */
const completedFindings = (outcomes: PhaseOutcome[]): Finding[] => {
  const rawFindings = outcomes.flatMap((outcome) => {
    return outcome.status === "completed" ? outcome.result.review.findings : []
  })
  return filterNonFindings(rawFindings).findings
}

/**
 * Runs each stage's phases concurrently, the first one with a short lead, and
 * the stages in order, passing every earlier stage's findings (non-findings
 * removed) to the next stage as prior findings.
 * runPhase must bound active calls using the same deadline as remainingReviewMs;
 * this dispatcher only prevents new stages from starting after expiry.
 * Outcomes come back in stage-then-phase order regardless of completion
 * order. Throws AllPhasesFailedError only when no phase completed.
 */
export const runStages = async (
  {
    stages,
    runPhase,
    remainingReviewMs,
  }: {
    stages: ReviewStage[]
    runPhase: RunPhase
    remainingReviewMs: () => number
  },
  logger: Logger,
): Promise<PhaseOutcome[]> => {
  if (stages.length === 0) {
    throw new Error("no review phases to run")
  }

  // Loop-threaded: each stage appends its outcomes, and the next stage's
  // prior findings are read from everything completed so far.
  let outcomes: PhaseOutcome[] = []
  for (const [stageIndex, stage] of stages.entries()) {
    if (remainingReviewMs() <= 0) {
      const skippedPhases = stages.slice(stageIndex).flat()
      logger.warn("skipping remaining review stages after the review deadline", {
        skippedPhases: skippedPhases.map((phase) => phase.id),
      })
      outcomes = [
        ...outcomes,
        ...skippedPhases.map((phase): PhaseOutcome => ({
          phase,
          status: "failed",
          error: new Error("not attempted: review deadline exceeded"),
          deadlineExceeded: true,
        })),
      ]
      break
    }
    const stageOutcomes = await runStage(
      { stage, priorFindings: completedFindings(outcomes), runPhase },
      logger,
    )
    outcomes = [...outcomes, ...stageOutcomes]

    const keyRejected = stageOutcomes.some(
      (outcome) => outcome.status === "failed" && isKeyRejected(outcome.error),
    )
    const remainingStages = stages.slice(stageIndex + 1)

    if (keyRejected && remainingStages.length > 0) {
      const skippedPhases = remainingStages.flat()
      logger.warn("skipping remaining review stages after an auth/credit abort", {
        skippedPhases: skippedPhases.map((phase) => phase.id),
      })
      outcomes = [...outcomes, ...skippedPhases.map(notAttempted)]
      break
    }
  }

  const anyCompleted = outcomes.some((outcome) => outcome.status === "completed")

  if (anyCompleted) return outcomes
  throw new AllPhasesFailedError(outcomes)
}
