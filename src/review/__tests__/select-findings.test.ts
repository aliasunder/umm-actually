import { describe, expect, it } from "vitest"
import { selectFindings } from "../select-findings.js"
import { makeFinding } from "./make-finding.js"

describe("selectFindings", () => {
  it("drops findings below the severity threshold and counts them", () => {
    const lowFinding = makeFinding({ severity: "low", line: 1 })
    const mediumFinding = makeFinding({ severity: "medium", line: 10 })
    const highFinding = makeFinding({ severity: "high", line: 20 })

    const result = selectFindings({
      findings: [lowFinding, mediumFinding, highFinding],
      severityThreshold: "medium",
      maxFindings: undefined,
    })

    expect(result).toEqual({
      selected: [highFinding, mediumFinding],
      droppedBelowThreshold: 1,
      droppedAsOverlapping: 0,
      droppedByCap: [],
    })
  })

  it("keeps the higher-severity finding when same-category findings overlap in a file", () => {
    const lowDuplicate = {
      ...makeFinding({ severity: "low", line: 145 }),
      modelUsed: "model/low",
    }
    const highOriginal = {
      ...makeFinding({ severity: "high", line: 145 }),
      modelUsed: "model/high",
    }

    const result = selectFindings({
      findings: [lowDuplicate, highOriginal],
      severityThreshold: "low",
      maxFindings: undefined,
    })

    expect(result).toEqual({
      selected: [highOriginal],
      droppedBelowThreshold: 0,
      droppedAsOverlapping: 1,
      droppedByCap: [],
    })
  })

  it("keeps the higher-confidence finding when same-category findings overlap at equal severity", () => {
    // The line order favors the unsure finding, so only confidence can put
    // the other one first
    const unsureRange = makeFinding({ confidence: "low", line: 140, end_line: 150 })
    const confidentDuplicate = makeFinding({ confidence: "high", line: 145 })

    const result = selectFindings({
      findings: [unsureRange, confidentDuplicate],
      severityThreshold: "low",
      maxFindings: undefined,
    })

    expect(result).toEqual({
      selected: [confidentDuplicate],
      droppedBelowThreshold: 0,
      droppedAsOverlapping: 1,
      droppedByCap: [],
    })
  })

  it("deduplicates overlapping line ranges of the same category", () => {
    const rangeFinding = makeFinding({
      line: 140,
      end_line: 150,
      severity: "high",
    })
    const containedFinding = makeFinding({
      line: 145,
      end_line: null,
      severity: "medium",
    })

    const result = selectFindings({
      findings: [rangeFinding, containedFinding],
      severityThreshold: "low",
      maxFindings: undefined,
    })

    expect(result).toEqual({
      selected: [rangeFinding],
      droppedBelowThreshold: 0,
      droppedAsOverlapping: 1,
      droppedByCap: [],
    })
  })

  it("deduplicates against an inverted range (end_line before line)", () => {
    const invertedRangeFinding = makeFinding({
      line: 150,
      end_line: 140,
      severity: "high",
    })
    const containedFinding = makeFinding({
      line: 145,
      end_line: null,
      severity: "medium",
    })

    const result = selectFindings({
      findings: [invertedRangeFinding, containedFinding],
      severityThreshold: "low",
      maxFindings: undefined,
    })

    expect(result).toEqual({
      selected: [invertedRangeFinding],
      droppedBelowThreshold: 0,
      droppedAsOverlapping: 1,
      droppedByCap: [],
    })
  })

  it("does not deduplicate same-category overlapping findings in different files", () => {
    const firstFileFinding = makeFinding({ file: "src/a.ts", line: 145 })
    const secondFileFinding = makeFinding({ file: "src/b.ts", line: 145 })

    const result = selectFindings({
      findings: [firstFileFinding, secondFileFinding],
      severityThreshold: "low",
      maxFindings: undefined,
    })

    expect(result).toEqual({
      selected: [firstFileFinding, secondFileFinding],
      droppedBelowThreshold: 0,
      droppedAsOverlapping: 0,
      droppedByCap: [],
    })
  })

  it("does not deduplicate overlapping findings of different categories", () => {
    const correctnessFinding = makeFinding({
      category: "correctness",
      line: 145,
    })
    const testsFinding = makeFinding({ category: "tests", line: 145 })

    const result = selectFindings({
      findings: [correctnessFinding, testsFinding],
      severityThreshold: "low",
      maxFindings: undefined,
    })

    expect(result).toEqual({
      selected: [correctnessFinding, testsFinding],
      droppedBelowThreshold: 0,
      droppedAsOverlapping: 0,
      droppedByCap: [],
    })
  })

  it("sorts by severity descending, then file, then line when confidence matches", () => {
    const lowEarly = makeFinding({ severity: "low", file: "a.ts", line: 1 })
    const criticalLate = makeFinding({
      severity: "critical",
      file: "z.ts",
      line: 900,
    })
    const mediumFirstFile = makeFinding({
      severity: "medium",
      file: "a.ts",
      line: 90,
    })
    const mediumSecondFileEarly = makeFinding({
      severity: "medium",
      file: "b.ts",
      line: 5,
    })
    const mediumSecondFileLate = makeFinding({
      severity: "medium",
      file: "b.ts",
      line: 50,
    })

    const result = selectFindings({
      findings: [
        lowEarly,
        mediumSecondFileLate,
        criticalLate,
        mediumSecondFileEarly,
        mediumFirstFile,
      ],
      severityThreshold: "low",
      maxFindings: undefined,
    })

    expect(result).toEqual({
      selected: [
        criticalLate,
        mediumFirstFile,
        mediumSecondFileEarly,
        mediumSecondFileLate,
        lowEarly,
      ],
      droppedBelowThreshold: 0,
      droppedAsOverlapping: 0,
      droppedByCap: [],
    })
  })

  it("sorts by confidence descending within one severity, before file and line", () => {
    const lowConfidence = makeFinding({ confidence: "low", file: "a.ts", line: 1 })
    const mediumConfidence = makeFinding({ confidence: "medium", file: "b.ts", line: 1 })
    const highConfidence = makeFinding({ confidence: "high", file: "c.ts", line: 1 })

    const result = selectFindings({
      findings: [lowConfidence, mediumConfidence, highConfidence],
      severityThreshold: "low",
      maxFindings: undefined,
    })

    expect(result).toEqual({
      selected: [highConfidence, mediumConfidence, lowConfidence],
      droppedBelowThreshold: 0,
      droppedAsOverlapping: 0,
      droppedByCap: [],
    })
  })

  it("sorts a higher severity first even when its confidence is lower", () => {
    const mildConfident = makeFinding({ severity: "medium", confidence: "high", line: 1 })
    const severeUnsure = makeFinding({ severity: "high", confidence: "low", line: 10 })

    const result = selectFindings({
      findings: [mildConfident, severeUnsure],
      severityThreshold: "low",
      maxFindings: undefined,
    })

    expect(result).toEqual({
      selected: [severeUnsure, mildConfident],
      droppedBelowThreshold: 0,
      droppedAsOverlapping: 0,
      droppedByCap: [],
    })
  })

  it("posts every finding when no cap is provided", () => {
    const manyFindings = Array.from({ length: 25 }, (_, index) =>
      makeFinding({ line: index + 1, category: "correctness" }),
    )

    const result = selectFindings({
      findings: manyFindings,
      severityThreshold: "low",
      maxFindings: undefined,
    })

    expect(result).toEqual({
      selected: manyFindings,
      droppedBelowThreshold: 0,
      droppedAsOverlapping: 0,
      droppedByCap: [],
    })
  })

  it("caps at max_findings keeping the most severe, and reports the dropped ones", () => {
    const criticalFinding = {
      ...makeFinding({ severity: "critical", line: 1 }),
      modelUsed: "model/critical",
    }
    const highFinding = {
      ...makeFinding({ severity: "high", line: 10 }),
      modelUsed: "model/high",
    }
    const lowFinding = {
      ...makeFinding({ severity: "low", line: 20 }),
      modelUsed: "model/low",
    }

    const result = selectFindings({
      findings: [lowFinding, highFinding, criticalFinding],
      severityThreshold: "low",
      maxFindings: 2,
    })

    expect(result).toEqual({
      selected: [criticalFinding, highFinding],
      droppedBelowThreshold: 0,
      droppedAsOverlapping: 0,
      droppedByCap: [lowFinding],
    })
  })

  it("caps the less confident finding first at equal severity", () => {
    const unsureFinding = makeFinding({ confidence: "medium", line: 1 })
    const confidentFinding = makeFinding({ confidence: "high", line: 10 })

    const result = selectFindings({
      findings: [unsureFinding, confidentFinding],
      severityThreshold: "low",
      maxFindings: 1,
    })

    expect(result).toEqual({
      selected: [confidentFinding],
      droppedBelowThreshold: 0,
      droppedAsOverlapping: 0,
      droppedByCap: [unsureFinding],
    })
  })

  it("does not report a cap drop when the cap exceeds the finding count", () => {
    const finding = makeFinding()

    const result = selectFindings({
      findings: [finding],
      severityThreshold: "low",
      maxFindings: 10,
    })

    expect(result).toEqual({
      selected: [finding],
      droppedBelowThreshold: 0,
      droppedAsOverlapping: 0,
      droppedByCap: [],
    })
  })
})
