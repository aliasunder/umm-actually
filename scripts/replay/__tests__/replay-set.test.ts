import { createHash } from "node:crypto"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"
import { createTestLogger } from "../../../src/__tests__/test-logger.js"
import type { ReplayedCase } from "../replay-case.js"
import {
  readCaseResult,
  type CaseFile,
  type CaseResult,
  type Configuration,
} from "../replay-files.js"
import { replaySet, type ReplaySetResult } from "../replay-set.js"

const makeCaseFile = (caseIds: string[]): CaseFile => ({
  inputs: { model: "vendor/shared", contextBudgetTokens: "1000" },
  cases: caseIds.map((id) => ({
    id,
    repositoryUrl: "https://example.com/repository.git",
    prNumber: 1,
    title: id,
    body: null,
    headRef: "feature",
    baseRef: "main",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
  })),
})

const makeConfiguration = (name: string): Configuration => ({
  name,
  inputs: { model: "vendor/model", phases: "combined" },
})

const makeReplayedCase = (costUsd: number): ReplayedCase => ({
  outcome: { status: "reviewed" },
  findings: [],
  unidentifiedCommentCount: 0,
  attempts: [{ phase: "combined", model: "vendor/model", outcome: "accepted", costUsd }],
  durationMs: 10,
})

type RunCase = Parameters<typeof replaySet>[0]["runCase"]

const createOutputFolder = (): string => {
  const outputFolder = mkdtempSync(join(tmpdir(), "umm-actually-replay-set-"))
  onTestFinished(() => rmSync(outputFolder, { recursive: true, force: true }))
  return outputFolder
}

const runSet = async ({
  caseIds,
  configurations,
  openrouterApiKey = "secret-key",
  maxCostUsd = 100,
  savedResults = [],
  outputFolder = createOutputFolder(),
  runCase,
}: {
  caseIds: string[]
  configurations: Configuration[]
  openrouterApiKey?: string
  maxCostUsd?: number
  savedResults?: CaseResult[]
  outputFolder?: string
  runCase: RunCase
}): Promise<ReplaySetResult & { outputFolder: string }> => {
  const result = await replaySet(
    {
      caseFile: makeCaseFile(caseIds),
      configurations,
      openrouterApiKey,
      engineCommit: "abc",
      engineTree: "tree",
      maxCostUsd,
      savedResults,
      outputFolder,
      runCase,
    },
    createTestLogger(),
  )
  return { ...result, outputFolder }
}

describe("replaySet", () => {
  it("saves each case with what it ran on and without the key", async () => {
    const { runs, outputFolder } = await runSet({
      caseIds: ["case-01"],
      configurations: [makeConfiguration("main")],
      runCase: async () => makeReplayedCase(0.5),
    })
    const saved = readCaseResult(join(outputFolder, "main-run-1/case-01.json"))
    const [reviewCase] = makeCaseFile(["case-01"]).cases

    expect(saved).toEqual({
      configuration: "main",
      inputs: { model: "vendor/model", phases: "combined", contextBudgetTokens: "1000" },
      engineCommit: "abc",
      engineTree: "tree",
      caseId: "case-01",
      caseHash: createHash("sha256").update(JSON.stringify(reviewCase)).digest("hex"),
      ...makeReplayedCase(0.5),
    })
    expect(runs).toEqual([{ configuration: "main", results: [saved] }])
  })

  it("numbers configurations of one name as runs of it", async () => {
    const { runs, outputFolder } = await runSet({
      caseIds: ["case-01"],
      configurations: [makeConfiguration("main"), makeConfiguration("main")],
      runCase: async () => makeReplayedCase(0),
    })

    expect(readdirSync(outputFolder)).toEqual(["main-run-1", "main-run-2"])
    expect(runs.map(({ configuration, results }) => [configuration, results.length])).toEqual([
      ["main", 1],
      ["main", 1],
    ])
  })

  it("starts every configuration of a case before the next case", async () => {
    const started: string[] = []
    await runSet({
      caseIds: ["case-01", "case-02"],
      configurations: [makeConfiguration("main"), makeConfiguration("other")],
      runCase: async ({ reviewCase }, logger) => {
        started.push(reviewCase.id)
        logger.info("started")
        return makeReplayedCase(0)
      },
    })

    expect(started).toEqual(["case-01", "case-01", "case-02", "case-02"])
  })

  it("keeps the finished cases when another one throws", async () => {
    const { runs, outputFolder } = await runSet({
      caseIds: ["case-01", "case-02"],
      configurations: [makeConfiguration("main")],
      runCase: async ({ reviewCase }) => {
        if (reviewCase.id === "case-02") throw new Error("no such commit")
        return makeReplayedCase(0.5)
      },
    })

    expect(readCaseResult(join(outputFolder, "main-run-1/case-01.json")).outcome).toEqual({
      status: "reviewed",
    })
    expect(runs[0]?.results.map(({ caseId, outcome }) => ({ caseId, outcome }))).toEqual([
      { caseId: "case-01", outcome: { status: "reviewed" } },
      { caseId: "case-02", outcome: { status: "failed", error: "[Error]: no such commit" } },
    ])
  })

  it("starts no case once the recorded cost reaches the limit", async () => {
    const caseIds = ["case-01", "case-02", "case-03", "case-04", "case-05", "case-06"]
    const { runs, notStartedCount } = await runSet({
      caseIds,
      configurations: [makeConfiguration("main")],
      maxCostUsd: 1,
      runCase: async () => makeReplayedCase(1),
    })

    // Four cases were already running when the first one reached the limit
    expect(runs[0]?.results.map((result) => result.caseId)).toEqual(caseIds.slice(0, 4))
    expect(notStartedCount).toBe(2)
  })

  it("finishes a started case's other configurations after the limit", async () => {
    const { runs, notStartedCount } = await runSet({
      caseIds: ["case-01", "case-02", "case-03", "case-04"],
      // Three configurations and four workers: the fourth case starts mid-case-02
      configurations: ["first", "second", "third"].map(makeConfiguration),
      maxCostUsd: 1,
      runCase: async () => makeReplayedCase(1),
    })
    const caseIdsByRun = runs.map((run) => run.results.map((result) => result.caseId))

    expect(caseIdsByRun).toEqual([
      ["case-01", "case-02"],
      ["case-01", "case-02"],
      ["case-01", "case-02"],
    ])
    expect(notStartedCount).toBe(6)
  })

  it("refuses to write into a folder that already holds a run", async () => {
    const outputFolder = createOutputFolder()
    const started: string[] = []
    const params = {
      caseIds: ["case-01"],
      configurations: [makeConfiguration("main")],
      outputFolder,
      runCase: async ({ reviewCase }) => {
        started.push(reviewCase.id)
        return makeReplayedCase(0)
      },
    } satisfies Parameters<typeof runSet>[0]
    await runSet(params)

    await expect(runSet(params)).rejects.toHaveProperty(
      "message",
      `EEXIST: file already exists, mkdir '${join(outputFolder, "main-run-1")}'`,
    )
    expect(started).toEqual(["case-01"])
  })

  it("refuses saved results of another case version before running any case", async () => {
    const started: string[] = []
    const savedResult: CaseResult = {
      configuration: "earlier",
      inputs: {},
      engineCommit: "abc",
      engineTree: "tree",
      caseId: "case-01",
      caseHash: "hash of an earlier version",
      ...makeReplayedCase(0),
    }

    await expect(
      runSet({
        caseIds: ["case-01"],
        configurations: [makeConfiguration("main")],
        savedResults: [savedResult],
        runCase: async ({ reviewCase }) => {
          started.push(reviewCase.id)
          return makeReplayedCase(0)
        },
      }),
    ).rejects.toThrow(
      new Error(
        "the results of case-01 come from different versions of the case, so they cannot be compared",
      ),
    )
    expect(started).toEqual([])
  })

  it.each([
    {
      label: "a key with a line break, without repeating it",
      overrides: { openrouterApiKey: "secret\nkey" },
      message: "invalid action inputs — openrouter_api_key: must not contain spaces or line breaks",
    },
    {
      label: "a missing cost limit",
      overrides: { maxCostUsd: Number.NaN },
      message: "the cost limit must be a positive number of dollars",
    },
    {
      label: "a cost limit of zero",
      overrides: { maxCostUsd: 0 },
      message: "the cost limit must be a positive number of dollars",
    },
  ])("refuses $label before running any case", async ({ overrides, message }) => {
    const started: string[] = []

    await expect(
      runSet({
        caseIds: ["case-01"],
        configurations: [makeConfiguration("main")],
        ...overrides,
        runCase: async ({ reviewCase }) => {
          started.push(reviewCase.id)
          return makeReplayedCase(0)
        },
      }),
    ).rejects.toThrow(new Error(message))
    expect(started).toEqual([])
  })

  it("rejects an unknown phases value before running any case", async () => {
    const started: string[] = []

    await expect(
      runSet({
        caseIds: ["case-01"],
        configurations: [
          makeConfiguration("main"),
          { name: "other", inputs: { model: "vendor/model", phases: "paralel" } },
        ],
        runCase: async ({ reviewCase }) => {
          started.push(reviewCase.id)
          return makeReplayedCase(0)
        },
      }),
    ).rejects.toThrow(
      new Error(
        'invalid action inputs — phases: "paralel" is not one of combined | parallel | sequential',
      ),
    )
    expect(started).toEqual([])
  })

  it("rejects a wrong input before running any case", async () => {
    const configuration: Configuration = {
      name: "main",
      inputs: { model: "vendor/model", phases: "combined", contextBudgetTokens: "many" },
    }
    const started: string[] = []

    await expect(
      runSet({
        caseIds: ["case-01"],
        configurations: [configuration],
        runCase: async ({ reviewCase }) => {
          started.push(reviewCase.id)
          return makeReplayedCase(0)
        },
      }),
    ).rejects.toThrow(
      new Error('invalid action inputs — context_budget_tokens: "many" is not a positive integer'),
    )
    expect(started).toEqual([])
  })
})
