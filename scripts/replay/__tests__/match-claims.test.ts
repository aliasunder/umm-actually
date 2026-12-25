import { describe, expect, it } from "vitest"
import { findMatchingClaim } from "../match-claims.js"
import type { Claim } from "../replay-files.js"

/** `count` distinct words that no other prefix shares. */
const makeWords = (prefix: string, count: number): string[] => {
  return Array.from({ length: count }, (_, index) => `${prefix}${index}`)
}

const makeClaim = (overrides: Partial<Claim> = {}): Claim => ({
  caseId: "case-01",
  label: "valid",
  title: "Close the handle when parsing throws",
  description: "The reader keeps its file open.",
  foundIn: [],
  otherWordings: [],
  locations: [{ file: "src/reader.ts", line: 100 }],
  ...overrides,
})

type Finding = Parameters<typeof findMatchingClaim>[0]["finding"]

const makeFinding = (overrides: Partial<Finding> = {}): Finding => ({
  title: "Close the handle when parsing throws",
  description: "The reader keeps its file open.",
  ...overrides,
})

/** A claim and a finding of 100 distinct words together, `sharedCount` of them
 *  common, with no description, so their similarity is sharedCount / 100. */
const makePairSharing = (sharedCount: number): { claim: Claim; finding: Finding } => {
  const shared = makeWords("shared", sharedCount)
  const ownCount = 100 - sharedCount
  const claimWords = makeWords("claim", Math.floor(ownCount / 2))
  const findingWords = makeWords("finding", Math.ceil(ownCount / 2))
  return {
    claim: makeClaim({ title: [...shared, ...claimWords].join(" "), description: "" }),
    finding: { title: [...shared, ...findingWords].join(" "), description: "" },
  }
}

describe("findMatchingClaim", () => {
  it.each([
    { sharedPercent: 25, matches: true },
    { sharedPercent: 24, matches: false },
  ])("matches $sharedPercent% shared words: $matches", ({ sharedPercent, matches }) => {
    const { claim, finding } = makePairSharing(sharedPercent)

    expect(findMatchingClaim({ finding, claims: [claim] })).toEqual(
      matches ? { claim, ambiguous: false } : undefined,
    )
  })

  it("weighs the titles and the full texts equally", () => {
    // Titles share 2 of 4 words (0.50). Full texts share 2 of 14 (0.14), or
    // 2 of 104 (0.02) with the longer descriptions, which is a mean of 0.26
    const title = { claim: "alpha beta gamma", finding: "alpha beta delta" }
    const describe = (prefix: string, count: number) => makeWords(prefix, count).join(" ")
    const claim = makeClaim({ title: title.claim, description: describe("claim", 5) })
    const wordyClaim = makeClaim({ title: title.claim, description: describe("claim", 95) })
    const unrelatedTitle = makeClaim({ title: "omega", description: claim.description })
    const finding = { title: title.finding, description: describe("finding", 5) }

    expect(findMatchingClaim({ finding, claims: [claim] })?.claim).toBe(claim)
    expect(findMatchingClaim({ finding, claims: [wordyClaim] })?.claim).toBe(wordyClaim)
    expect(findMatchingClaim({ finding, claims: [unrelatedTitle] })).toBeUndefined()
  })

  it("matches a rewording recorded on the claim", () => {
    const rewording = { title: "Leaked descriptor", description: "Nothing closes it on failure." }
    const claim = makeClaim({ otherWordings: [rewording] })
    const finding = makeFinding(rewording)

    expect(findMatchingClaim({ finding, claims: [claim] })?.claim).toBe(claim)
    expect(findMatchingClaim({ finding, claims: [makeClaim()] })).toBeUndefined()
  })

  it("prefers the claim that shares the most words", () => {
    const shorter = makeClaim({ title: "Close the handle", description: "" })
    const closest = makeClaim()

    expect(findMatchingClaim({ finding: makeFinding(), claims: [shorter, closest] })?.claim).toBe(
      closest,
    )
  })

  it("marks a match ambiguous when a claim with another label is a candidate", () => {
    const valid = makeClaim()
    const rebutted = makeClaim({ label: "rebutted", title: "Close the handle", description: "" })

    expect(findMatchingClaim({ finding: makeFinding(), claims: [rebutted, valid] })).toEqual({
      claim: valid,
      ambiguous: true,
    })
  })
})
