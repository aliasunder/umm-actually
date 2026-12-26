import { describe, expect, it } from "vitest"
import { mergePhaseFindings } from "../merge-phase-findings.js"
import { makeFinding } from "./make-finding.js"

describe("mergePhaseFindings", () => {
  it("collapses a cross-phase overlap across categories, keeping the higher severity in the earlier position", () => {
    const correctnessFinding = {
      ...makeFinding({
        line: 10,
        category: "correctness",
        severity: "medium",
        title: "Correctness phase",
      }),
      modelUsed: "model/correctness",
    }
    const subtleBugsFinding = {
      ...makeFinding({
        line: 10,
        category: "subtle_bugs",
        severity: "high",
        title: "Subtle bugs phase",
      }),
      modelUsed: "model/subtle-bugs",
    }
    const unrelatedFinding = {
      ...makeFinding({ line: 40, title: "Unrelated" }),
      modelUsed: "model/correctness",
    }

    const merged = mergePhaseFindings([[correctnessFinding, unrelatedFinding], [subtleBugsFinding]])

    expect(merged).toEqual({
      findings: [subtleBugsFinding, unrelatedFinding],
      duplicatesAcrossPhases: 1,
    })
  })

  it("keeps the higher confidence on an equal-severity overlap, even from a later phase", () => {
    const unsureEarlierFinding = makeFinding({
      line: 10,
      confidence: "medium",
      title: "Earlier phase",
    })
    const confidentLaterFinding = makeFinding({
      line: 10,
      category: "subtle_bugs",
      confidence: "high",
      title: "Later phase",
    })

    const merged = mergePhaseFindings([[unsureEarlierFinding], [confidentLaterFinding]])

    expect(merged).toEqual({
      findings: [confidentLaterFinding],
      duplicatesAcrossPhases: 1,
    })
  })

  it("keeps the higher severity over a higher confidence", () => {
    const severeUnsureFinding = makeFinding({
      line: 10,
      severity: "high",
      confidence: "low",
      title: "Earlier phase",
    })
    const mildConfidentFinding = makeFinding({
      line: 10,
      category: "subtle_bugs",
      severity: "medium",
      confidence: "high",
      title: "Later phase",
    })

    const merged = mergePhaseFindings([[severeUnsureFinding], [mildConfidentFinding]])

    expect(merged).toEqual({
      findings: [severeUnsureFinding],
      duplicatesAcrossPhases: 1,
    })
  })

  it("keeps the earlier phase's finding when severity and confidence both match", () => {
    const earlierFinding = {
      ...makeFinding({ line: 10, title: "Earlier phase" }),
      modelUsed: "model/earlier",
    }
    const laterFinding = {
      ...makeFinding({
        line: 10,
        category: "subtle_bugs",
        title: "Later phase",
      }),
      modelUsed: "model/later",
    }

    const merged = mergePhaseFindings([[earlierFinding], [laterFinding]])

    expect(merged).toEqual({
      findings: [earlierFinding],
      duplicatesAcrossPhases: 1,
    })
  })

  it("treats a range as overlapping when a later phase's line falls inside it", () => {
    const rangeFinding = makeFinding({ line: 10, end_line: 15 })
    const insideRangeFinding = makeFinding({
      line: 12,
      category: "tests",
      severity: "critical",
    })

    const merged = mergePhaseFindings([[rangeFinding], [insideRangeFinding]])

    expect(merged).toEqual({
      findings: [insideRangeFinding],
      duplicatesAcrossPhases: 1,
    })
  })

  it("evicts every overlapping finding a range candidate outranks, not only the first", () => {
    const lineTenFinding = makeFinding({ line: 10, title: "Line 10" })
    const lineTwelveFinding = makeFinding({
      line: 12,
      category: "conventions",
      title: "Line 12",
    })
    const rangeFinding = makeFinding({
      line: 10,
      end_line: 12,
      category: "subtle_bugs",
      severity: "high",
      title: "Range 10 to 12",
    })

    const merged = mergePhaseFindings([[lineTenFinding], [lineTwelveFinding], [rangeFinding]])

    expect(merged).toEqual({
      findings: [rangeFinding],
      duplicatesAcrossPhases: 2,
    })
  })

  it("drops a range candidate that fails to outrank one of the findings it overlaps", () => {
    const lineTenFinding = makeFinding({ line: 10, title: "Line 10" })
    const lineTwelveFinding = makeFinding({
      line: 12,
      category: "conventions",
      severity: "high",
      title: "Line 12",
    })
    const rangeFinding = makeFinding({
      line: 10,
      end_line: 12,
      category: "subtle_bugs",
      severity: "high",
      title: "Range 10 to 12",
    })

    const merged = mergePhaseFindings([[lineTenFinding], [lineTwelveFinding], [rangeFinding]])

    expect(merged).toEqual({
      findings: [lineTenFinding, lineTwelveFinding],
      duplicatesAcrossPhases: 1,
    })
  })

  it("never compares findings from the same phase, so a one-phase run passes through unchanged", () => {
    const correctnessFinding = makeFinding({ line: 10 })
    const subtleBugsFinding = makeFinding({
      line: 10,
      category: "subtle_bugs",
      severity: "high",
    })

    const merged = mergePhaseFindings([[correctnessFinding, subtleBugsFinding]])

    expect(merged).toEqual({
      findings: [correctnessFinding, subtleBugsFinding],
      duplicatesAcrossPhases: 0,
    })
  })

  it("keeps cross-phase findings on non-overlapping lines of the same file", () => {
    const firstFinding = makeFinding({ line: 10, end_line: 12 })
    const secondFinding = makeFinding({ line: 13, category: "subtle_bugs" })

    const merged = mergePhaseFindings([[firstFinding], [secondFinding]])

    expect(merged).toEqual({
      findings: [firstFinding, secondFinding],
      duplicatesAcrossPhases: 0,
    })
  })

  it("keeps cross-phase findings on the same lines of different files", () => {
    const greeterFinding = makeFinding({ line: 10 })
    const registryFinding = makeFinding({
      line: 10,
      file: "src/registry.ts",
      category: "subtle_bugs",
    })

    const merged = mergePhaseFindings([[greeterFinding], [registryFinding]])

    expect(merged).toEqual({
      findings: [greeterFinding, registryFinding],
      duplicatesAcrossPhases: 0,
    })
  })

  it("returns nothing for no phases", () => {
    expect(mergePhaseFindings([])).toEqual({
      findings: [],
      duplicatesAcrossPhases: 0,
    })
  })
})
