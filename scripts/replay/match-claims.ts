import { normalizeTitle, titleSimilarity } from "../../src/review/title-similarity.js"
import type { Claim, ReplayedFinding } from "./replay-files.js"

/** Similarity from which a finding counts as the claim, wherever it points: a
 *  repeat often names another line or file. Unrelated findings of one review
 *  stayed below it when it was set by hand on a replay. It leans towards missing
 *  a repeat, because a person reads what matched nothing, while a wrong match
 *  is counted. */
const SIMILARITY_FLOOR = 0.25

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

/** The known claim a replayed finding most likely repeats, or undefined. The
 *  caller passes the claims of the finding's own case. A match is a candidate
 *  for a person to read, because shared words can mislead. */
export const findMatchingClaim = ({
  finding,
  claims,
}: {
  finding: Wording
  claims: readonly Claim[]
}): ClaimMatch | undefined => {
  const candidates = claims
    .map((claim) => {
      const similarities = [claim, ...claim.otherWordings].map((wording) => {
        return compareWordings(finding, wording)
      })
      return { claim, similarity: Math.max(...similarities) }
    })
    .filter(({ similarity }) => similarity >= SIMILARITY_FLOOR)
    .toSorted((left, right) => right.similarity - left.similarity)
  const best = candidates[0]

  if (!best) return undefined

  return {
    claim: best.claim,
    ambiguous: candidates.some((candidate) => candidate.claim.label !== best.claim.label),
  }
}
