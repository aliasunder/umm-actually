import { describe, expect, it } from "vitest"
import { computeSignFlipProbability, renderComparison, type ReplayRun } from "../compare-results.js"
import type { CaseResult, Claim, ReplayedFinding } from "../replay-files.js"

const makeClaim = (caseId: string, overrides: Partial<Claim> = {}): Claim => ({
  caseId,
  label: "valid",
  title: "Known claim",
  description: "",
  foundIn: [],
  otherWordings: [],
  locations: [{ file: "src/a.ts", line: 10 }],
  ...overrides,
})

const makeFinding = (overrides: Partial<ReplayedFinding> = {}): ReplayedFinding => ({
  phase: "combined",
  modelUsed: "vendor/model",
  file: "src/a.ts",
  line: 10,
  category: "correctness",
  severity: "low",
  confidence: "high",
  title: "Known claim",
  description: "",
  failureScenario: "",
  inline: true,
  ...overrides,
})

const makeResult = (
  configuration: string,
  caseId: string,
  overrides: Partial<CaseResult> = {},
): CaseResult => ({
  configuration,
  inputs: { model: "vendor/model", phases: "combined" },
  engineCommit: "0123456789abcdef",
  engineTree: "tree",
  caseId,
  caseHash: `hash of ${caseId}`,
  outcome: { status: "reviewed" },
  findings: [],
  unidentifiedCommentCount: 0,
  attempts: [{ phase: "combined", model: "vendor/model", outcome: "accepted", costUsd: 0.25 }],
  durationMs: 60_000,
  ...overrides,
})

/** One run over `caseIds`, repeating the known claim of each case listed. */
const makeRun = (
  configuration: string,
  { caseIds, reproducedIn }: { caseIds: string[]; reproducedIn: string[] },
): ReplayRun => ({
  configuration,
  results: caseIds.map((caseId) => {
    return makeResult(configuration, caseId, {
      findings: reproducedIn.includes(caseId) ? [makeFinding()] : [],
    })
  }),
})

const SIX_CASES = ["case-01", "case-02", "case-03", "case-04", "case-05", "case-06"]

const getSection = (report: string, heading: string): string | undefined => {
  return report
    .split("\n\n## ")
    .find((section) => section.startsWith(heading))
    ?.slice(heading.length)
    .trim()
}

describe("computeSignFlipProbability", () => {
  it.each([
    { label: "no reviews", netChanges: [], expected: 1 },
    { label: "no change", netChanges: [0, 0], expected: 1 },
    {
      label: "six reviews gaining one claim each",
      netChanges: [1, 1, 1, 1, 1, 1],
      expected: 0.03125,
    },
    {
      label: "six reviews losing one claim each",
      netChanges: [-1, -1, -1, -1, -1, -1],
      expected: 0.03125,
    },
    { label: "two reviews gaining three claims each", netChanges: [3, 3], expected: 0.5 },
    { label: "a mixed result", netChanges: [2, -1, 1], expected: 0.75 },
  ])("gives the known probability for $label", ({ netChanges, expected }) => {
    expect(computeSignFlipProbability(netChanges)).toBe(expected)
  })
})

describe("renderComparison", () => {
  it("reports a change when every review loses its claim", () => {
    const claims = SIX_CASES.map((caseId) => makeClaim(caseId))
    const report = renderComparison({
      runs: [
        makeRun("main", { caseIds: SIX_CASES, reproducedIn: SIX_CASES }),
        makeRun("candidate", { caseIds: SIX_CASES, reproducedIn: [] }),
      ],
      claims,
    })

    expect(getSection(report, "Changes")).toBe(
      [
        "- main to candidate, valid claims: **change** (0 gained, 6 lost over 1 pair of runs, p = 0.031). Net change per review: case-01 -1, case-02 -1, case-03 -1, case-04 -1, case-05 -1, case-06 -1.",
        "- main to candidate, rebutted claims: no change shown (0 gained, 0 lost over 1 pair of runs, p = 1.000). Net change per review: none.",
      ].join("\n"),
    )
  })

  it("adds the pairs of repeated runs into one test, each run used once", () => {
    const caseIds = ["case-01", "case-02", "case-03"]
    const report = renderComparison({
      runs: [
        makeRun("main", { caseIds, reproducedIn: [] }),
        makeRun("main", { caseIds, reproducedIn: [] }),
        makeRun("candidate", { caseIds, reproducedIn: caseIds }),
        makeRun("candidate", { caseIds, reproducedIn: caseIds }),
      ],
      claims: caseIds.map((caseId) => makeClaim(caseId)),
    })

    expect(getSection(report, "Changes")?.split("\n")[0]).toBe(
      "- main to candidate, valid claims: **change** (6 gained, 0 lost over 2 pairs of runs, p = 0.031). Net change per review: case-01 +1, case-02 +1, case-03 +1, case-01 +1, case-02 +1, case-03 +1.",
    )
  })

  it("compares a single configuration with its own second run", () => {
    const report = renderComparison({
      runs: [
        makeRun("main", { caseIds: ["case-01"], reproducedIn: ["case-01"] }),
        makeRun("main", { caseIds: ["case-01"], reproducedIn: [] }),
      ],
      claims: [makeClaim("case-01")],
    })

    expect(getSection(report, "Changes")?.split("\n")[0]).toBe(
      "- main, run 1 to run 2, valid claims: no change shown (0 gained, 1 lost over 1 pair of runs, p = 1.000). Net change per review: case-01 -1.",
    )
  })

  it("leaves contributed claims out of the test while a finding is unjudged", () => {
    const caseIds = ["case-01"]
    const unjudged = makeFinding({ title: "Something new" })
    const report = renderComparison({
      runs: [
        makeRun("main", { caseIds, reproducedIn: caseIds }),
        {
          configuration: "candidate",
          results: [makeResult("candidate", "case-01", { findings: [unjudged] })],
        },
      ],
      claims: [makeClaim("case-01", { foundIn: ["main"] })],
    })

    expect(getSection(report, "Changes")?.split("\n")[0]).toBe(
      "- main to candidate, valid claims: no change shown (0 gained, 0 lost over 1 pair of runs, p = 1.000). Net change per review: none. Claims these configurations contributed are left out until every finding is judged.",
    )
  })

  it("tests contributed claims once every finding is judged", () => {
    const caseIds = ["case-01"]
    const report = renderComparison({
      runs: [
        makeRun("main", { caseIds, reproducedIn: caseIds }),
        makeRun("candidate", { caseIds, reproducedIn: [] }),
      ],
      claims: [makeClaim("case-01", { foundIn: ["main"] })],
    })

    expect(getSection(report, "Changes")?.split("\n")[0]).toBe(
      "- main to candidate, valid claims: no change shown (0 gained, 1 lost over 1 pair of runs, p = 1.000). Net change per review: case-01 -1.",
    )
  })

  it("compares only the cases every run reviewed in full and names the others", () => {
    const report = renderComparison({
      runs: [
        makeRun("main", {
          caseIds: ["case-01", "case-02", "case-03", "case-04"],
          reproducedIn: [],
        }),
        {
          configuration: "candidate",
          results: [
            makeResult("candidate", "case-01"),
            makeResult("candidate", "case-02", {
              outcome: { status: "skipped", reason: "empty diff" },
            }),
            makeResult("candidate", "case-03", {
              outcome: { status: "incomplete", failedPhases: ["subtle-bugs"] },
            }),
            makeResult("candidate", "case-04", {
              outcome: { status: "failed", error: "[Error]: no route" },
            }),
          ],
        },
      ],
      claims: [makeClaim("case-01"), makeClaim("case-02")],
    })

    expect(getSection(report, "Left out")).toBe(
      [
        "- candidate run 1, case-02: skipped: empty diff",
        "- candidate run 1, case-03: incomplete, without subtle-bugs",
        "- candidate run 1, case-04: failed: [Error]: no route",
      ].join("\n"),
    )
    expect(report.split("\n").slice(4, 8)).toEqual([
      "| run | reviewed | incomplete | skipped | failed | valid claims | rebutted claims | unjudged findings | cost | unpriced attempts | fallback phases | median time |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| main run 1 | 4 | 0 | 0 | 0 | 0 of 1 | 0 of 0 | 0 | $1.00 | 0 | 0 | 60s |",
      "| candidate run 1 | 1 | 1 | 1 | 1 | 0 of 1 | 0 of 0 | 0 | $1.00 | 0 | 0 | 60s |",
    ])
  })

  it("counts attempts without a price and phases the fallback model served", () => {
    const report = renderComparison({
      runs: [
        {
          configuration: "main",
          results: [
            makeResult("main", "case-01", {
              attempts: [
                { phase: "combined", model: "vendor/model", outcome: "timeout", costUsd: null },
                { phase: "combined", model: "vendor/backup", outcome: "accepted", costUsd: 0.5 },
              ],
            }),
          ],
        },
      ],
      claims: [],
    })

    expect(report.split("\n").slice(6, 9)).toEqual([
      "| main run 1 | 1 | 0 | 0 | 0 | 0 | $0.50 | 1 | 1 | 60s |",
      "",
      "- main run 1: `vendor/model`, combined, engine at 01234567",
    ])
  })

  it("splits findings by phase and severity and lists each case", () => {
    const judged = makeFinding({ phase: "subtle-bugs", severity: "high" })
    const unjudged = makeFinding({ title: "Something new" })
    const report = renderComparison({
      runs: [
        {
          configuration: "main",
          results: [makeResult("main", "case-01", { findings: [judged, unjudged] })],
        },
      ],
      claims: [
        makeClaim("case-01", { label: "rebutted" }),
        makeClaim("case-01", { title: "Never found", locations: [{ file: "src/z.ts", line: 1 }] }),
      ],
    })

    expect(getSection(report, "Findings by phase")).toBe(
      [
        "| run | phase | valid | rebutted | other | unjudged |",
        "| --- | --- | --- | --- | --- | --- |",
        "| main run 1 | combined | 0 | 0 | 0 | 1 |",
        "| main run 1 | subtle-bugs | 0 | 1 | 0 | 0 |",
      ].join("\n"),
    )
    expect(getSection(report, "Findings by severity")).toBe(
      [
        "| run | severity | valid | rebutted | other | unjudged |",
        "| --- | --- | --- | --- | --- | --- |",
        "| main run 1 | high | 0 | 1 | 0 | 0 |",
        "| main run 1 | low | 0 | 0 | 0 | 1 |",
      ].join("\n"),
    )
    expect(getSection(report, "Cases")).toBe(
      [
        "### case-01",
        "main run 1:",
        "- `src/a.ts:10` Known claim (subtle-bugs, high) → rebutted: Known claim\n- `src/a.ts:10` Something new (combined, low) → unjudged",
        "Claims no run reproduced:",
        "- valid: Never found",
      ].join("\n\n"),
    )
  })

  it("counts findings only, not labels, when no claims are given", () => {
    const results = [makeResult("main", "case-01", { findings: [makeFinding(), makeFinding()] })]
    const report = renderComparison({ runs: [{ configuration: "main", results }], claims: [] })

    expect(getSection(report, "Findings by phase")).toBe(
      ["| run | phase | findings |", "| --- | --- | --- |", "| main run 1 | combined | 2 |"].join(
        "\n",
      ),
    )
    expect(getSection(report, "Changes")).toBeUndefined()
  })

  it("says nothing was compared when no case was reviewed by every run", () => {
    const failed = makeResult("candidate", "case-01", {
      outcome: { status: "failed", error: "[Error]: no route" },
    })
    const report = renderComparison({
      runs: [
        makeRun("main", { caseIds: ["case-01"], reproducedIn: [] }),
        { configuration: "candidate", results: [failed] },
      ],
      claims: [makeClaim("case-01")],
    })

    expect(getSection(report, "Changes")).toBe(
      "Nothing to compare: no case was reviewed in full by every run.",
    )
  })

  it("names a case one run has no result for", () => {
    const report = renderComparison({
      runs: [
        makeRun("main", { caseIds: ["case-01", "case-02"], reproducedIn: [] }),
        makeRun("candidate", { caseIds: ["case-01"], reproducedIn: [] }),
      ],
      claims: [],
    })

    expect(getSection(report, "Left out")).toBe("- candidate run 1, case-02: no result")
  })

  it("names the cases of claims that no run covers", () => {
    const report = renderComparison({
      runs: [makeRun("main", { caseIds: ["case-01"], reproducedIn: [] })],
      claims: [makeClaim("case-01"), makeClaim("case-0l"), makeClaim("case-0l")],
    })

    expect(report.split("\n")).toContain("2 claim(s) name a case no run has: case-0l.")
  })

  it("mentions no stray claims when every claim's case has a result", () => {
    const report = renderComparison({
      runs: [makeRun("main", { caseIds: ["case-01"], reproducedIn: [] })],
      claims: [makeClaim("case-01")],
    })

    expect(report).not.toContain("name a case no run has")
  })

  it.each([
    { label: "engine code", overrides: { engineTree: "another tree" } },
    { label: "inputs", overrides: { inputs: { model: "vendor/other", phases: "combined" } } },
  ])("refuses runs of one name with different $label", ({ overrides }) => {
    const runs: ReplayRun[] = [
      { configuration: "main", results: [makeResult("main", "case-01")] },
      { configuration: "main", results: [makeResult("main", "case-01", overrides)] },
    ]

    expect(() => renderComparison({ runs, claims: [] })).toThrow(
      new Error(
        'the runs named "main" used different engine code or inputs; give each configuration its own name',
      ),
    )
  })

  it("accepts runs of one name whose inputs are listed in another order", () => {
    const reordered = makeResult("main", "case-01", {
      inputs: { phases: "combined", model: "vendor/model" },
    })
    const runs: ReplayRun[] = [
      { configuration: "main", results: [makeResult("main", "case-01")] },
      { configuration: "main", results: [reordered] },
    ]

    expect(renderComparison({ runs, claims: [] })).toContain("| main run 2 | 1 |")
  })

  it("refuses results that read different versions of a case", () => {
    const runs: ReplayRun[] = [
      { configuration: "main", results: [makeResult("main", "case-01")] },
      {
        configuration: "candidate",
        results: [makeResult("candidate", "case-01", { caseHash: "another hash" })],
      },
    ]

    expect(() => renderComparison({ runs, claims: [] })).toThrow(
      new Error(
        "the results of case-01 come from different versions of the case, so they cannot be compared",
      ),
    )
  })
})
