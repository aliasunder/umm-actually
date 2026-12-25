import { z } from "zod"
import { LINE_BREAK_CHARACTERS } from "../diff/quoted-paths.js"

export const FINDING_CATEGORIES = [
  "correctness",
  "security",
  "conventions",
  "tests",
  "subtle_bugs",
  "ci",
] as const
export type FindingCategory = (typeof FINDING_CATEGORIES)[number]

export const FINDING_SEVERITIES = ["critical", "high", "medium", "low"] as const
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number]

/**
 * Validates the severity_threshold action input against the severity
 * vocabulary this module owns — the domain validates the value, config
 * validates shape only (same split as resolveStages). Called at startup so
 * a bad threshold crashes before any OpenRouter call.
 */
export const resolveSeverityThreshold = (severityThresholdInput: string): FindingSeverity => {
  const matchedSeverity = FINDING_SEVERITIES.find((severity) => severity === severityThresholdInput)

  if (matchedSeverity === undefined) {
    throw new Error(
      `unknown severity_threshold "${severityThresholdInput}" — valid: ${FINDING_SEVERITIES.join(" | ")}`,
    )
  }
  return matchedSeverity
}

export const FINDING_CONFIDENCES = ["high", "medium", "low"] as const
export type FindingConfidence = (typeof FINDING_CONFIDENCES)[number]

/** Higher rank = more severe; used for sorting and threshold comparison. */
export const SEVERITY_RANK: Record<FindingSeverity, number> = {
  critical: 3,
  high: 2,
  medium: 1,
  low: 0,
}

const CONFIDENCE_RANK: Record<FindingConfidence, number> = {
  high: 2,
  medium: 1,
  low: 0,
}

/** Returns a negative number when `first` ranks higher, as a sort comparator
 *  needs, and zero when severity and confidence both match. */
export const compareBySeverityThenConfidence = (first: Finding, second: Finding): number => {
  const severityDifference = SEVERITY_RANK[second.severity] - SEVERITY_RANK[first.severity]

  if (severityDifference !== 0) return severityDifference
  return CONFIDENCE_RANK[second.confidence] - CONFIDENCE_RANK[first.confidence]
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

/** The file path is interpolated into an HTML-comment anchor
 *  (`<!-- umm-actually:file:category:line -->`): a `-->` would close the
 *  comment early and inject model-controlled content into the rendered
 *  body, and any line break would break the anchor's single-line round-trip.
 *  Enforced via refine, not .regex, so the constraint stays out of the
 *  JSON schema sent to OpenRouter (provider pattern support varies). */
const isSafeFilePath = (file: string): boolean => {
  return !file.includes("-->") && file.search(LINE_BREAK_CHARACTERS) === -1
}

/**
 * Wire format is snake_case — this is the JSON shape the LLM emits.
 * strictObject + nullable-instead-of-optional keeps the derived JSON schema
 * compatible with strict structured-output mode (every key required,
 * additionalProperties: false).
 */
const findingSchema = z.strictObject({
  file: z.string().min(1).refine(isSafeFilePath, 'file must be a single-line path without "-->"'),
  line: z.int().positive(),
  end_line: z.int().positive().nullable(),
  category: z.enum(FINDING_CATEGORIES),
  severity: z.enum(FINDING_SEVERITIES),
  confidence: z.enum(FINDING_CONFIDENCES),
  title: z.string().min(1),
  description: z.string().min(1),
  suggestion: z.string().nullable(),
  failure_scenario: z.string().min(1),
})

export const reviewResponseSchema = z.strictObject({
  // First property on purpose: the model reasons before it reports, even
  // under strict structured output where free-form CoT is unavailable.
  analysis: z.string(),
  findings: z.array(findingSchema),
})

export type Finding = z.infer<typeof findingSchema>
export type AttributedFinding = Finding & { modelUsed: string }
export type ReviewResponse = z.infer<typeof reviewResponseSchema>

/** JSON schema handed to OpenRouter as the request's `text.format.schema`. */
export const reviewResponseJsonSchema: Record<string, unknown> =
  z.toJSONSchema(reviewResponseSchema)
