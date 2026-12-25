import { findMatchingClaim } from "../../scripts/replay/match-claims.js"
import type { Claim } from "../../scripts/replay/replay-files.js"
import type { Finding } from "./finding.js"

/** Findings that repeat no claim a person already rejected. */
export const dropRejectedFindings = (
  findings: Finding[],
  rejectedClaims: readonly Claim[],
): Finding[] => {
  return findings.filter((finding) => {
    return findMatchingClaim({ finding, claims: rejectedClaims }) === undefined
  })
}
