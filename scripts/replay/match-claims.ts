import { normalizeTitle, titleSimilarity } from "../../src/review/title-similarity.js"
import { normalizeWorkspacePath } from "../../src/review/workspace-path.js"
import type { Claim, ReplayedFinding } from "./replay-files.js"

/** Two findings this close in one file are candidates whatever their words.
 *  Distinct findings of one review sit this close in under one pair in ten. */
const NEAR_LINES = 5

/** Farther apart than NEAR_LINES, the words have to agree too. */
const NEARBY_LINES = 15

/** Just above what 95% of distinct nearby findings share (0.29). */
const NEARBY_TEXT_SIMILARITY = 0.3

/** Same floor as the engine's own duplicate check across nearby lines. */
const SAME_FILE_TITLE_SIMILARITY = 0.5

type FindingText = Pick<ReplayedFinding, "title" | "description">

export type ClaimMatch = {
  claim: Claim
  /** Another claim with a different label was a candidate too. */
  ambiguous: boolean
}

const compareWords = (leftText: string, rightText: string): number => {
  return titleSimilarity({
    leftTokens: normalizeTitle(leftText),
    rightTokens: normalizeTitle(rightText),
  })
}

const joinFindingText = ({ title, description }: FindingText): string => `${title} ${description}`

const isCandidate = ({
  lineDistance,
  textSimilarity,
  sameFileTitleSimilarity,
}: {
  lineDistance: number
  textSimilarity: number
  sameFileTitleSimilarity: number
}): boolean => {
  if (lineDistance <= NEAR_LINES) return true
  if (lineDistance <= NEARBY_LINES && textSimilarity >= NEARBY_TEXT_SIMILARITY) return true
  return sameFileTitleSimilarity >= SAME_FILE_TITLE_SIMILARITY
}

/** The known claim a replayed finding most likely repeats, or undefined. The
 *  caller passes the claims of the finding's own case. A match is a candidate
 *  for a person to read: position and shared words can both mislead. */
export const findMatchingClaim = ({
  finding,
  claims,
}: {
  finding: Pick<ReplayedFinding, "file" | "line" | "title" | "description">
  claims: readonly Claim[]
}): ClaimMatch | undefined => {
  const candidates = claims
    .flatMap((claim) => {
      const lineDistances = claim.locations
        .filter((location) => {
          return normalizeWorkspacePath(location.file) === normalizeWorkspacePath(finding.file)
        })
        .map((location) => Math.abs(location.line - finding.line))

      if (lineDistances.length === 0) return []

      const lineDistance = Math.min(...lineDistances)
      const textSimilarity = compareWords(joinFindingText(finding), joinFindingText(claim))
      const sameFileTitleSimilarity = compareWords(finding.title, claim.title)

      return isCandidate({ lineDistance, textSimilarity, sameFileTitleSimilarity })
        ? [{ claim, lineDistance, textSimilarity }]
        : []
    })
    .toSorted((left, right) => {
      return right.textSimilarity - left.textSimilarity || left.lineDistance - right.lineDistance
    })
  const best = candidates[0]

  if (!best) return undefined

  return {
    claim: best.claim,
    ambiguous: candidates.some((candidate) => candidate.claim.label !== best.claim.label),
  }
}
