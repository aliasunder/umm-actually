import * as core from "@actions/core"
import { context, getOctokit } from "@actions/github"
import { OpenRouter as OpenRouterAgent } from "@openrouter/agent"
import envVar from "env-var"
import { ACTION_INPUT_NAMES, ACTION_OUTPUT_NAMES, parseConfig, type RawInputs } from "./config.js"
import { createContextReader } from "./context/workspace.js"
import { createGithubClient } from "./github/client.js"
import { resolvePullRequestEvent } from "./github/event.js"
import { createLogger, describeError } from "./logger.js"
import { createOpenRouterClient } from "./openrouter/client.js"
import { createPromptedGenerateFindings, orchestrate } from "./orchestrate.js"
import { resolvePullRequestSettings } from "./pull-request-settings.js"

const actionStartedAt = performance.now()
const logger = createLogger("umm-actually")

// The action's own unawaited promises cannot reject, so a rejection here comes
// from a promise inside an SDK. Logging it keeps Node from exiting mid-review
process.on("unhandledRejection", (error) => {
  logger.warn("unhandled promise rejection (likely SDK internal)", {
    error: describeError(error),
  })
})

// Cleanups to run when the job is cancelled. It holds at most one entry, the
// open check run's completion call, registered only while that run is open.
// A Set lets the unregister callback delete exactly the cleanup it added.
// Mutable on purpose — signal handlers can only reach shared state
const cancellationCleanups = new Set<() => Promise<void>>()

// First signal wins — Actions sends SIGINT and then SIGTERM seconds apart,
// and the second handler must not exit while the first's API call is in
// flight. Mutable because signal handlers can only share state
let cancellationExitStarted = false

// A cancelled job stops the container with SIGINT/SIGTERM and only a short
// grace window before SIGKILL, so each cleanup must be one quick API call.
// Node runs as PID 1 in the action container and PID 1 ignores unhandled
// signals — without these handlers a cancellation never reaches this process
const exitOnCancellationSignal = (signalName: NodeJS.Signals): void => {
  if (cancellationExitStarted) return
  cancellationExitStarted = true
  // Observed, not awaited — a signal handler cannot await. The one cleanup that
  // can be registered is completeCheckRunSafely, which catches its own errors
  void (async () => {
    const pendingCleanups = [...cancellationCleanups]
    cancellationCleanups.clear()

    // A signal can arrive before the check run exists, so the line states
    // whether there is one to close
    logger.warn("cancellation signal received — closing any open check run before exit", {
      signal: signalName,
      checkRunOpen: pendingCleanups.length > 0,
    })

    for (const pendingCleanup of pendingCleanups) {
      await pendingCleanup()
    }
    process.exit(1)
  })()
}
process.on("SIGINT", exitOnCancellationSignal)
process.on("SIGTERM", exitOnCancellationSignal)

/**
 * Collects raw inputs at the SDK boundary.
 * - Strings come from getInput.
 * - Booleans come pre-parsed from getBooleanInput, which accepts only the YAML
 *   1.2 core-schema values (true|True|TRUE / false|False|FALSE) and throws on
 *   anything else, an empty value included. So for an empty boolean input,
 *   collectRawInputs skips getBooleanInput and passes undefined.
 * - The runner fills in the action.yml default for an omitted input. For an
 *   explicitly empty one, parseConfig applies the same default, except for
 *   priority_docs, where empty disables priority docs.
 * - The default of fallback_model depends on the model, so action.yml leaves it
 *   empty and parseConfig chooses it.
 */
const collectRawInputs = (): RawInputs => ({
  githubToken: core.getInput(ACTION_INPUT_NAMES.githubToken, { required: true }),
  openrouterApiKey: core.getInput(ACTION_INPUT_NAMES.openrouterApiKey, { required: true }),
  model: core.getInput(ACTION_INPUT_NAMES.model),
  fallbackModel: core.getInput(ACTION_INPUT_NAMES.fallbackModel),
  requestTimeoutSeconds: core.getInput(ACTION_INPUT_NAMES.requestTimeoutSeconds),
  reviewTimeoutSeconds: core.getInput(ACTION_INPUT_NAMES.reviewTimeoutSeconds),
  maxFindings: core.getInput(ACTION_INPUT_NAMES.maxFindings),
  severityThreshold: core.getInput(ACTION_INPUT_NAMES.severityThreshold),
  conventionsFile: core.getInput(ACTION_INPUT_NAMES.conventionsFile),
  conventionsBudgetTokens: core.getInput(ACTION_INPUT_NAMES.conventionsBudgetTokens),
  phases: core.getInput(ACTION_INPUT_NAMES.phases),
  contextBudgetTokens: core.getInput(ACTION_INPUT_NAMES.contextBudgetTokens),
  traceRelatedFiles: core.getInput(ACTION_INPUT_NAMES.traceRelatedFiles)
    ? core.getBooleanInput(ACTION_INPUT_NAMES.traceRelatedFiles)
    : undefined,
  maxScanFiles: core.getInput(ACTION_INPUT_NAMES.maxScanFiles),
  maxScanBytes: core.getInput(ACTION_INPUT_NAMES.maxScanBytes),
  maxRelatedFiles: core.getInput(ACTION_INPUT_NAMES.maxRelatedFiles),
  maxRelatedDocs: core.getInput(ACTION_INPUT_NAMES.maxRelatedDocs),
  priorityDocs: core.getInput(ACTION_INPUT_NAMES.priorityDocs),
  excludePaths: core.getInput(ACTION_INPUT_NAMES.excludePaths),
  diffExcludePaths: core.getInput(ACTION_INPUT_NAMES.diffExcludePaths),
  respectLinguistGenerated: core.getInput(ACTION_INPUT_NAMES.respectLinguistGenerated)
    ? core.getBooleanInput(ACTION_INPUT_NAMES.respectLinguistGenerated)
    : undefined,
  costSummary: core.getInput(ACTION_INPUT_NAMES.costSummary)
    ? core.getBooleanInput(ACTION_INPUT_NAMES.costSummary)
    : undefined,
  prNumberOverride: core.getInput(ACTION_INPUT_NAMES.prNumberOverride),
})

try {
  const workflowInputs = collectRawInputs()

  // Only the inputs in INPUTS_A_COMMENT_CANNOT_SET are taken from here. A comment
  // on the PR can still change every other input, so those come from `config`
  // below. The token is needed first, because its client reads the comments
  const { githubToken, openrouterApiKey, prNumberOverride } = parseConfig(workflowInputs)
  core.setSecret(githubToken)
  core.setSecret(openrouterApiKey)

  const workspaceRoot = envVar.from(process.env).get("GITHUB_WORKSPACE").required().asString()
  const { owner, repo } = context.repo
  const githubClient = createGithubClient({ octokit: getOctokit(githubToken), owner, repo }, logger)
  const resolvedEvent = resolvePullRequestEvent(
    { eventName: context.eventName, payload: context.payload, prNumberOverride },
    logger,
  )
  const { config, pullRequestSettings } = await resolvePullRequestSettings(
    { workflowInputs, resolvedEvent, githubClient },
    logger,
  )

  const reviewDeadline = actionStartedAt + config.reviewTimeoutSeconds * 1000
  const remainingReviewMs = (): number => {
    return Math.max(0, reviewDeadline - performance.now())
  }

  const result = await orchestrate(
    {
      config,
      pullRequestSettings,
      remainingReviewMs,
      resolvedEvent,
      githubClient,
      contextReader: createContextReader(
        {
          workspaceRoot,
          maxScanFiles: config.maxScanFiles,
          maxScanBytes: config.maxScanBytes,
          // workspace uses noun-first (relatedFilesMax); config uses limit-first (maxRelatedFiles)
          relatedFilesMax: config.maxRelatedFiles,
          relatedDocsMax: config.maxRelatedDocs,
          excludePaths: config.excludePaths,
          remainingReviewMs,
        },
        logger,
      ),
      generateFindings: createPromptedGenerateFindings(
        {
          // createOpenRouterClient takes no logger because each review phase
          // passes its own phase-tagged logger to requestReview
          openrouterClient: createOpenRouterClient({
            agent: new OpenRouterAgent({ apiKey: openrouterApiKey }),
            requestTimeoutMs: config.requestTimeoutSeconds * 1000,
            remainingReviewMs,
          }),
          model: config.model,
          fallbackModel: config.fallbackModel,
        },
        logger,
      ),
      registerCancellationCleanup: (cleanup) => {
        cancellationCleanups.add(cleanup)
        return () => {
          cancellationCleanups.delete(cleanup)
        }
      },
    },
    logger,
  )

  core.setOutput(ACTION_OUTPUT_NAMES.findingsCount, result.findingsCount)
  core.setOutput(ACTION_OUTPUT_NAMES.reviewUrl, result.reviewUrl)
  core.setOutput(ACTION_OUTPUT_NAMES.modelUsed, result.modelUsed)
  core.setOutput(ACTION_OUTPUT_NAMES.skippedReason, result.skippedReason)
  if (result.reviewSummaryMarkdown) {
    core.summary.addRaw(result.reviewSummaryMarkdown).addRaw("\n\n")
  }
  if (config.costSummary && result.costSummaryMarkdown) {
    core.summary.addRaw(result.costSummaryMarkdown)
  }
  if (!core.summary.isEmptyBuffer()) {
    await core.summary.write()
  }
} catch (error) {
  core.setFailed(error instanceof Error ? error.message : String(error))
}

// A request abandoned at its deadline may still hold a socket open, which
// keeps the event loop alive and the job running after the review has
// posted. No argument: Node uses process.exitCode, which setFailed sets.
process.exit()
