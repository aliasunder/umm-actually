import type { Finding, FindingSeverity } from "./finding.js"
import { compareBySeverityThenConfidence, SEVERITY_RANK } from "./finding.js"

export type SelectionResult<FindingType extends Finding> = {
  selected: FindingType[]
  droppedBelowThreshold: number
  droppedAsOverlapping: number
  droppedByCap: FindingType[]
}

// The model can emit an inverted range (end_line before line); order the ends
// so an inverted range can't slip past the overlap check and post a duplicate.
// comment-mapping independently degrades the same case to a single-line comment.
const lineRange = (finding: Finding): { start: number; end: number } => {
  const endLine = finding.end_line ?? finding.line
  return {
    start: Math.min(finding.line, endLine),
    end: Math.max(finding.line, endLine),
  }
}

export const rangesOverlap = (first: Finding, second: Finding): boolean => {
  const firstRange = lineRange(first)
  const secondRange = lineRange(second)
  return firstRange.start <= secondRange.end && secondRange.start <= firstRange.end
}

const isDuplicate = (candidate: Finding, kept: Finding): boolean => {
  return (
    candidate.file === kept.file &&
    candidate.category === kept.category &&
    rangesOverlap(candidate, kept)
  )
}

/**
 * Threshold-filter, dedupe, sort, and (only when a cap was provided) cap.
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

  // Sort with the full comparator before deduping — dedupe preserves order,
  // so the kept finding in any duplicate pair is always the more severe one,
  // or the more confident one at equal severity (ties broken deterministically
  // by file, then line), and the result needs no second sort.
  const sorted = [...aboveThreshold].sort((first, second) => {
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
