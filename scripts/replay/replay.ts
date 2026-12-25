/** Runs the review engine over past pull requests and compares the results.
 *  README.md in this folder explains its files and its report. */
import { execFileSync } from "node:child_process"
import { mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { OpenRouter as OpenRouterAgent } from "@openrouter/agent"
import envVar from "env-var"
import { createLogger, describeError } from "../../src/logger.js"
import { createOpenRouterClient } from "../../src/openrouter/client.js"
import { createPromptedGenerateFindings } from "../../src/orchestrate.js"
import { renderComparison, type ReplayRun } from "./compare-results.js"
import { replayCase, type CreateGenerateFindings } from "./replay-case.js"
import { readCaseFile, readCaseResult, readClaims, readConfigurations } from "./replay-files.js"
import { replaySet, type ReplaySetResult } from "./replay-set.js"

const logger = createLogger("replay")

// A rejection here comes from a promise inside an SDK. Without this handler
// Node would exit and end every case still running
process.on("unhandledRejection", (error) => {
  logger.warn("unhandled promise rejection (likely SDK internal)", { error: describeError(error) })
})

const createGenerateFindings: CreateGenerateFindings = (
  { config, remainingReviewMs },
  caseLogger,
) => {
  return createPromptedGenerateFindings(
    {
      openrouterClient: createOpenRouterClient({
        agent: new OpenRouterAgent({ apiKey: config.openrouterApiKey }),
        requestTimeoutMs: config.requestTimeoutSeconds * 1000,
        remainingReviewMs,
      }),
      model: config.model,
      fallbackModel: config.fallbackModel,
    },
    caseLogger,
  )
}

const readSavedRun = (folder: string): ReplayRun => {
  const results = readdirSync(folder)
    .filter((fileName) => fileName.endsWith(".json"))
    .toSorted()
    .map((fileName) => readCaseResult(join(folder, fileName)))
  const [configuration, ...otherConfigurations] = new Set(
    results.map((result) => result.configuration),
  )

  if (!configuration || otherConfigurations.length > 0) {
    throw new Error(`${folder} must hold the results of exactly one run`)
  }
  return { configuration, results }
}

const readCostLimit = (value: string | undefined): number => {
  const maxCostUsd = Number(value)

  if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0) {
    throw new Error("--max-cost-usd must be a positive number of dollars")
  }
  return maxCostUsd
}

const readApiKey = (): string => {
  const apiKey = envVar.from(process.env).get("OPENROUTER_API_KEY").required().asString().trim()

  // Node refuses a header with a line break and quotes the whole header in its
  // error, which would put the key into the saved results
  if (/\s/.test(apiKey))
    throw new Error("OPENROUTER_API_KEY must not contain spaces or line breaks")

  return apiKey
}

/** Names the engine code a result came from. Refuses uncommitted changes under
 *  src/, because two different edits would then carry the same name. */
const readEngineVersion = (): { engineCommit: string; engineTree: string } => {
  const runGit = (...gitArguments: string[]): string => {
    return execFileSync("git", ["-C", import.meta.dirname, ...gitArguments], {
      encoding: "utf8",
    }).trim()
  }

  if (runGit("status", "--porcelain", "--", ":/src")) {
    throw new Error("commit the changes under src/ first, so the results name the code they ran")
  }
  return { engineCommit: runGit("rev-parse", "HEAD"), engineTree: runGit("rev-parse", "HEAD:src") }
}

const runReplay = async (): Promise<void> => {
  const { values: options } = parseArgs({
    options: {
      cases: { type: "string" },
      claims: { type: "string" },
      configurations: { type: "string" },
      "max-cost-usd": { type: "string" },
      results: { type: "string", multiple: true, default: [] },
      out: { type: "string" },
    },
  })
  const { cases: casesPath, configurations: configurationsPath, out: outputFolder } = options

  if (!outputFolder) throw new Error("--out must name the folder to write to")
  if (!configurationsPath && options.results.length === 0) {
    throw new Error("nothing to compare: pass --configurations, --results or both")
  }

  const claims = options.claims ? readClaims(options.claims) : []
  const savedRuns = options.results.map(readSavedRun)
  mkdirSync(outputFolder, { recursive: true })

  const replayConfigurations = async (path: string): Promise<ReplaySetResult> => {
    if (!casesPath) throw new Error("--configurations needs --cases")

    return replaySet(
      {
        ...readEngineVersion(),
        caseFile: readCaseFile(casesPath),
        configurations: readConfigurations(path),
        openrouterApiKey: readApiKey(),
        savedResults: savedRuns.flatMap((run) => run.results),
        maxCostUsd: readCostLimit(options["max-cost-usd"]),
        outputFolder,
        runCase: (params, caseLogger) => {
          return replayCase({ ...params, createGenerateFindings }, caseLogger)
        },
      },
      logger,
    )
  }
  const { runs, notStartedCount } = configurationsPath
    ? await replayConfigurations(configurationsPath)
    : { runs: [], notStartedCount: 0 }

  const comparison = renderComparison({ runs: [...savedRuns, ...runs], claims })
  writeFileSync(join(outputFolder, "comparison.md"), `${comparison}\n`)
  // Awaited, because the exit below would cut off what a slow pipe has not read
  await new Promise((resolve) => process.stdout.write(`\n${comparison}\n`, resolve))

  const failedCount = runs
    .flatMap((run) => run.results)
    .filter((result) => result.outcome.status === "failed").length

  if (failedCount > 0 || notStartedCount > 0) {
    process.stderr.write(`\n${failedCount} review(s) failed, ${notStartedCount} not started\n`)
    process.exitCode = 1
  }
}

try {
  await runReplay()
} catch (error) {
  process.stderr.write(`${describeError(error)}\n`)
  process.exitCode = 1
}

// A request abandoned at its deadline can hold a socket open and keep the
// process alive. No argument: Node uses process.exitCode
process.exit()
