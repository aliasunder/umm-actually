import { normalizeTitle, titleSimilarity } from "../../src/review/title-similarity.js"
import { normalizeWorkspacePath } from "../../src/review/workspace-path.js"
import type { Claim, ReplayedFinding } from "./replay-files.js"

/** Similarity from which a finding counts as the claim, wherever it points: a
 *  repeat often names another line or file. Unrelated findings of one review
 *  stayed below 0.25 when the limits were set by hand on a replay. */
const SIMILARITY_FLOOR = 0.25

/** A finding within CLOSE_LINES of the claim needs a little less. */
const CLOSE_SIMILARITY_FLOOR = 0.2
const CLOSE_LINES = 5

type Wording = Pick<ReplayedFinding, "title" | "description">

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

/** The mean of the shared words in the titles and in the full texts. Titles
 *  alone vary too much, and full texts alone share a review's vocabulary. */
const compareWordings = (left: Wording, right: Wording): number => {
  const titleWordsShared = compareWords(left.title, right.title)
  const allWordsShared = compareWords(
    `${left.title} ${left.description}`,
    `${right.title} ${right.description}`,
  )
  return (titleWordsShared + allWordsShared) / 2
}

/** Lines between a finding and the claim's nearest location in the same file;
 *  Infinity when the claim names no line of that file. */
const measureLineDistance = (
  finding: Pick<ReplayedFinding, "file" | "line">,
  claim: Claim,
): number => {
  const lineDistances = claim.locations
    .filter((location) => {
      return normalizeWorkspacePath(location.file) === normalizeWorkspacePath(finding.file)
    })
    .map((location) => Math.abs(location.line - finding.line))
  return Math.min(...lineDistances)
}

/** The known claim a replayed finding most likely repeats, or undefined. The
 *  caller passes the claims of the finding's own case. A match is a candidate
 *  for a person to read, because shared words can mislead. */
export const findMatchingClaim = ({
  finding,
  claims,
}: {
  finding: Pick<ReplayedFinding, "file" | "line" | "title" | "description">
  claims: readonly Claim[]
}): ClaimMatch | undefined => {
  const candidates = claims
    .map((claim) => {
      const similarities = [claim, ...claim.otherWordings].map((wording) => {
        return compareWordings(finding, wording)
      })
      return {
        claim,
        similarity: Math.max(...similarities),
        lineDistance: measureLineDistance(finding, claim),
      }
    })
    .filter(({ similarity, lineDistance }) => {
      const floor = lineDistance <= CLOSE_LINES ? CLOSE_SIMILARITY_FLOOR : SIMILARITY_FLOOR
      return similarity >= floor
    })
    .toSorted((left, right) => {
      return right.similarity - left.similarity || left.lineDistance - right.lineDistance
    })
  const best = candidates[0]

  if (!best) return undefined

  return {
    claim: best.claim,
    ambiguous: candidates.some((candidate) => candidate.claim.label !== best.claim.label),
  }
}
