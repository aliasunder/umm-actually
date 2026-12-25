import type { Finding, FindingSeverity } from "./finding.js"
import { compareBySeverityThenConfidence, rangesOverlap, SEVERITY_RANK } from "./finding.js"

export type SelectionResult<FindingType extends Finding> = {
  selected: FindingType[]
  droppedBelowThreshold: number
  droppedAsOverlapping: number
  droppedByCap: FindingType[]
}

const isDuplicate = (candidate: Finding, kept: Finding): boolean => {
  return (
    candidate.file === kept.file &&
    candidate.category === kept.category &&
    rangesOverlap(candidate, kept)
  )
}

/**
 * Threshold-filter, sort, dedupe, and (only when a cap was provided) cap.
 * Dedupe keeps the higher severity, then the higher confidence, when two
 * findings of the same category overlap in the same file. Duplicates between
 * review phases are collapsed earlier, by merge-phase-findings.ts, without the
 * category match.
 */
export const selectFindings = <FindingType extends Finding>({
  findings,
  severityThreshold,
  maxFindings,
}: {
  findings: FindingType[]
  severityThreshold: FindingSeverity
  maxFindings: number | undefined
}): SelectionResult<FindingType> => {
  const aboveThreshold = findings.filter(
    (finding) => SEVERITY_RANK[finding.severity] >= SEVERITY_RANK[severityThreshold],
  )
  const droppedBelowThreshold = findings.length - aboveThreshold.length

  // Dedupe keeps the first finding of each overlapping pair. Sorting before it
  // makes that the higher-ranked finding, and the result needs no second sort.
  const sorted = aboveThreshold.toSorted((first, second) => {
    const rankDifference = compareBySeverityThenConfidence(first, second)

    if (rankDifference !== 0) return rankDifference
    if (first.file !== second.file) return first.file.localeCompare(second.file)
    return first.line - second.line
  })
  const deduplicated = sorted.reduce<FindingType[]>((kept, candidate) => {
    const duplicateOfKept = kept.some((existing) => isDuplicate(candidate, existing))
    return duplicateOfKept ? kept : [...kept, candidate]
  }, [])

  // Findings removed because another finding in the same file + category
  // covers an overlapping line range and ranks at least as high.
  const droppedAsOverlapping = aboveThreshold.length - deduplicated.length

  if (maxFindings === undefined || deduplicated.length <= maxFindings) {
    return {
      selected: deduplicated,
      droppedBelowThreshold,
      droppedAsOverlapping,
      droppedByCap: [],
    }
  }
  return {
    selected: deduplicated.slice(0, maxFindings),
    droppedBelowThreshold,
    droppedAsOverlapping,
    droppedByCap: deduplicated.slice(maxFindings),
  }
}
