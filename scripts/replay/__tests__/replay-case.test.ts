import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { createTestLogger } from "../../../src/__tests__/test-logger.js"
import { parseConfig, type ActionConfig } from "../../../src/config.js"
import { ReviewRequestError, type ModelAttempt } from "../../../src/openrouter/client.js"
import type { GenerateFindings } from "../../../src/orchestrate.js"
import type { Finding } from "../../../src/review/finding.js"
import { replayCase, type ReplayedCase } from "../replay-case.js"
import type { ReviewCase } from "../replay-files.js"

/** Creating a repository takes several git processes, slow under load. */
const GIT_TEST_TIMEOUT_MS = 30_000

const makeConfig = (phases: string): ActionConfig => {
  return parseConfig({
    githubToken: "unused",
    openrouterApiKey: "test-key",
    model: "vendor/model",
    fallbackModel: "",
    requestTimeoutSeconds: "",
    reviewTimeoutSeconds: "",
    maxFindings: "",
    severityThreshold: "",
    conventionsFile: "",
    conventionsBudgetTokens: "",
    phases,
    contextBudgetTokens: "",
    traceRelatedFiles: undefined,
    maxScanFiles: "",
    maxScanBytes: "",
    maxRelatedFiles: "",
    maxRelatedDocs: "",
    priorityDocs: "",
    excludePaths: "",
    diffExcludePaths: "",
    respectLinguistGenerated: undefined,
    costSummary: undefined,
    prNumberOverride: "",
  })
}

/** A repository whose second commit changes line 2 of src/counter.ts, or
 *  changes nothing when `changesFile` is false. */
const createReviewedRepository = ({ changesFile }: { changesFile: boolean }): ReviewCase => {
  const repositoryRoot = mkdtempSync(join(tmpdir(), "umm-actually-replay-test-"))
  onTestFinished(() => rmSync(repositoryRoot, { recursive: true, force: true }))

  const runGit = (...gitArguments: string[]): string => {
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"]
    const settings = [...identity, "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"]
    return execFileSync(
      "git",
      ["-C", repositoryRoot, "--git-dir=.git", "--work-tree=.", ...settings, ...gitArguments],
      {
        encoding: "utf8",
      },
    ).trim()
  }
  const commitCounter = (secondLine: string): string => {
    mkdirSync(join(repositoryRoot, "src"), { recursive: true })
    writeFileSync(join(repositoryRoot, "src/counter.ts"), `let count = 0\n${secondLine}\n`)
    runGit("add", ".")
    runGit("commit", "--quiet", "--allow-empty", "--message", "change")
    return runGit("rev-parse", "HEAD")
  }

  runGit("init", "--quiet")
  // GitHub serves any commit by its id; a local repository has to be told to
  runGit("config", "uploadpack.allowAnySHA1InWant", "true")
  const baseSha = commitCounter("count += 1")
  const headSha = commitCounter(changesFile ? "count += 2" : "count += 1")

  return {
    id: "case-01",
    repositoryUrl: pathToFileURL(repositoryRoot).href,
    prNumber: 7,
    title: "Count by two",
    body: "Counts faster.",
    headRef: "feature",
    baseRef: "main",
    headSha,
    baseSha,
  }
}

const makeFinding = (overrides: Partial<Finding> = {}): Finding => ({
  file: "src/counter.ts",
  line: 2,
  end_line: null,
  category: "subtle_bugs",
  severity: "low",
  confidence: "high",
  title: "Counts twice",
  description: "Each call adds two.",
  suggestion: null,
  failure_scenario: "One event counts as two.",
  ...overrides,
})

const makeAttempt = (overrides: Partial<ModelAttempt> = {}): ModelAttempt => ({
  model: "vendor/model",
  outcome: "accepted",
  promptTokens: 100,
  cachedPromptTokens: 0,
  completionTokens: 10,
  costUsd: 0.01,
  durationMs: 5,
  errorSummary: null,
  ...overrides,
})

/** A model that answers each phase with the findings listed for it. */
const createStubModel = (findingsByPhase: Record<string, Finding[]>): GenerateFindings => {
  return async ({ phase }) => ({
    review: { analysis: "", findings: findingsByPhase[phase.id] ?? [] },
    modelUsed: "vendor/model-routed",
    attempts: [makeAttempt()],
  })
}

const replay = async (
  generateFindings: GenerateFindings,
  { phases = "combined", changesFile = true }: { phases?: string; changesFile?: boolean } = {},
): Promise<Omit<ReplayedCase, "durationMs">> => {
  const { durationMs: _durationMs, ...replayedCase } = await replayCase(
    {
      reviewCase: createReviewedRepository({ changesFile }),
      config: makeConfig(phases),
      createGenerateFindings: () => generateFindings,
    },
    createTestLogger(),
  )
  return replayedCase
}

describe("replayCase", { timeout: GIT_TEST_TIMEOUT_MS }, () => {
  it("returns what the engine would post, inline and outside the diff", async () => {
    const outsideDiff = makeFinding({ line: 40, category: "tests", title: "Test the counter" })

    expect(await replay(createStubModel({ combined: [makeFinding(), outsideDiff] }))).toEqual({
      outcome: { status: "reviewed" },
      findings: [
        {
          phase: "combined",
          modelUsed: "vendor/model-routed",
          file: "src/counter.ts",
          line: 2,
          category: "subtle_bugs",
          severity: "low",
          confidence: "high",
          title: "Counts twice",
          description: "Each call adds two.",
          failureScenario: "One event counts as two.",
          inline: true,
        },
        {
          phase: "combined",
          modelUsed: "vendor/model-routed",
          file: "src/counter.ts",
          line: 40,
          category: "tests",
          severity: "low",
          confidence: "high",
          title: "Test the counter",
          description: "Each call adds two.",
          failureScenario: "One event counts as two.",
          inline: false,
        },
      ],
      unidentifiedCommentCount: 0,
      attempts: [{ phase: "combined", ...makeAttempt() }],
    })
  })

  it("gives the engine the case's pull request text, diff and checked-out files", async () => {
    const seen: { title: string; body: string | null; diff: string; files: string[] }[] = []
    await replay(async ({ prContext, annotatedDiff, changedFiles }) => {
      seen.push({
        title: prContext.title,
        body: prContext.body,
        diff: annotatedDiff,
        files: changedFiles.map((file) => file.content),
      })
      return { review: { analysis: "", findings: [] }, modelUsed: "vendor/model", attempts: [] }
    })

    expect(seen.map(({ diff: _diff, ...rest }) => rest)).toEqual([
      {
        title: "Count by two",
        body: "Counts faster.",
        files: ["let count = 0\ncount += 2\n"],
      },
    ])
    expect(seen[0]?.diff).toContain("count += 2")
  })

  it("gives a finding two phases report to the earlier phase, whichever ends first", async () => {
    const lateFirstPhase = Promise.withResolvers<undefined>()
    const answer = createStubModel({
      "correctness-security": [makeFinding()],
      "conventions-tests": [makeFinding()],
    })
    const { findings } = await replay(
      async (reviewContext) => {
        if (reviewContext.phase.id === "correctness-security") await lateFirstPhase.promise
        if (reviewContext.phase.id === "subtle-bugs")
          setTimeout(() => lateFirstPhase.resolve(undefined), 20)
        return answer(reviewContext)
      },
      { phases: "parallel" },
    )

    expect(findings.map(({ phase, title }) => ({ phase, title }))).toEqual([
      { phase: "correctness-security", title: "Counts twice" },
    ])
  })

  it("identifies the posted record when an earlier phase's twin was filtered out", async () => {
    // The engine drops a finding whose own scenario says nothing fails
    const droppedTwin = makeFinding({ failure_scenario: "None." })
    const { findings } = await replay(
      createStubModel({
        "correctness-security": [droppedTwin],
        "subtle-bugs": [makeFinding()],
      }),
      { phases: "parallel" },
    )

    expect(findings.map(({ phase, failureScenario }) => ({ phase, failureScenario }))).toEqual([
      { phase: "subtle-bugs", failureScenario: "One event counts as two." },
    ])
  })

  it("keeps the line of each finding when one text is reported at several places", async () => {
    const { findings } = await replay(
      createStubModel({ combined: [makeFinding({ line: 40 }), makeFinding({ line: 80 })] }),
    )

    expect(findings.map(({ line }) => line)).toEqual([40, 80])
  })

  it("leaves another repository alone when git exports GIT_DIR", async () => {
    const otherRepository = createReviewedRepository({ changesFile: true })
    const otherRoot = fileURLToPath(otherRepository.repositoryUrl)
    vi.stubEnv("GIT_DIR", join(otherRoot, ".git"))
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const { outcome } = await replay(createStubModel({ combined: [] }))
    vi.unstubAllEnvs()

    expect(outcome).toEqual({ status: "reviewed" })
    expect(
      execFileSync("git", ["-C", otherRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    ).toBe(otherRepository.headSha)
  })

  it("keeps a failed phase's billed attempts and calls the case incomplete", async () => {
    const answer = createStubModel({ "subtle-bugs": [makeFinding()] })
    const timedOut = makeAttempt({ outcome: "timeout", costUsd: 0.02 })
    const { outcome, attempts } = await replay(
      async (reviewContext) => {
        if (reviewContext.phase.id !== "conventions-tests") return answer(reviewContext)
        throw new ReviewRequestError({
          message: "gave up",
          attempts: [timedOut],
          keyRejected: false,
        })
      },
      { phases: "parallel" },
    )

    expect(outcome).toEqual({ status: "incomplete", failedPhases: ["conventions-tests"] })
    expect(attempts.toSorted((left, right) => left.phase.localeCompare(right.phase))).toEqual([
      { phase: "conventions-tests", ...timedOut },
      { phase: "correctness-security", ...makeAttempt() },
      { phase: "subtle-bugs", ...makeAttempt() },
    ])
  })

  it("reports a case failed when every phase fails", async () => {
    const { outcome, attempts } = await replay(async () => {
      throw new ReviewRequestError({
        message: "HTTP 403",
        attempts: [makeAttempt({ outcome: "api_error", costUsd: null })],
        keyRejected: true,
      })
    })

    expect(outcome).toEqual({
      status: "failed",
      error:
        "[AllPhasesFailedError]: every review phase failed: combined: [ReviewRequestError]: HTTP 403",
    })
    expect(attempts).toEqual([
      { phase: "combined", ...makeAttempt({ outcome: "api_error", costUsd: null }) },
    ])
  })

  it("reports a review the engine declined as skipped, not as reviewed", async () => {
    expect(await replay(createStubModel({}), { changesFile: false })).toEqual({
      outcome: { status: "skipped", reason: "empty diff" },
      findings: [],
      unidentifiedCommentCount: 0,
      attempts: [],
    })
  })
})
