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
  category: "correctness",
  severity: "medium",
  confidence: "high",
  foundIn: [],
  otherWordings: [],
  locations: [{ file: "src/reader.ts", line: 100 }],
  ...overrides,
})

type Finding = Parameters<typeof findMatchingClaim>[0]["finding"]

const makeFinding = (overrides: Partial<Finding> = {}): Finding => ({
  file: "src/reader.ts",
  line: 100,
  title: "Close the handle when parsing throws",
  description: "The reader keeps its file open.",
  ...overrides,
})

/** A claim and a finding of 100 distinct words together, `sharedCount` of them
 *  common, with no description, so their similarity is sharedCount / 100. */
const makePairSharing = (
  sharedCount: number,
  { line }: { line: number },
): { claim: Claim; finding: Finding } => {
  const shared = makeWords("shared", sharedCount)
  const ownCount = 100 - sharedCount
  const claimWords = makeWords("claim", Math.floor(ownCount / 2))
  const findingWords = makeWords("finding", Math.ceil(ownCount / 2))
  return {
    claim: makeClaim({ title: [...shared, ...claimWords].join(" "), description: "" }),
    finding: makeFinding({
      line,
      title: [...shared, ...findingWords].join(" "),
      description: "",
    }),
  }
}

describe("findMatchingClaim", () => {
  it.each([
    { label: "25% shared, 6 lines away", sharedCount: 25, line: 106, matches: true },
    { label: "24% shared, 6 lines away", sharedCount: 24, line: 106, matches: false },
    { label: "20% shared, 5 lines away", sharedCount: 20, line: 105, matches: true },
    { label: "19% shared, 5 lines away", sharedCount: 19, line: 105, matches: false },
  ])("applies the limit for $label", ({ sharedCount, line, matches }) => {
    const { claim, finding } = makePairSharing(sharedCount, { line })

    expect(findMatchingClaim({ finding, claims: [claim] })).toEqual(
      matches ? { claim, ambiguous: false } : undefined,
    )
  })

  it("weighs the titles and the full texts equally", () => {
    // Titles share 1 of 3 words (0.33) and full texts 1 of 13 (0.08): 0.21
    const claim = makeClaim({
      title: "alpha beta",
      description: makeWords("claim", 5).join(" "),
    })
    const finding = makeFinding({
      title: "alpha gamma",
      description: makeWords("finding", 5).join(" "),
    })

    expect(findMatchingClaim({ finding, claims: [claim] })?.claim).toBe(claim)
    expect(
      findMatchingClaim({ finding: { ...finding, line: 106 }, claims: [claim] }),
    ).toBeUndefined()
  })

  it("matches a repeat that names another file", () => {
    const claim = makeClaim()

    expect(
      findMatchingClaim({ finding: makeFinding({ file: "src/writer.ts" }), claims: [claim] }),
    ).toEqual({ claim, ambiguous: false })
  })

  it("does not match a different finding on the claim's own line", () => {
    const finding = makeFinding({ title: "Rename this helper", description: "Its name misleads." })

    expect(findMatchingClaim({ finding, claims: [makeClaim()] })).toBeUndefined()
  })

  it("matches a rewording recorded on the claim", () => {
    const rewording = { title: "Leaked descriptor", description: "Nothing closes it on failure." }
    const claim = makeClaim({ otherWordings: [rewording] })
    const finding = makeFinding({ ...rewording, line: 900 })

    expect(findMatchingClaim({ finding, claims: [claim] })?.claim).toBe(claim)
    expect(findMatchingClaim({ finding, claims: [makeClaim()] })).toBeUndefined()
  })

  it.each([
    { label: "a claim's second location", file: "src/reader.ts", line: 402 },
    { label: "a path written with a leading ./", file: "./src/reader.ts", line: 102 },
  ])("measures closeness to $label", ({ file, line }) => {
    // 20% shared only matches within 5 lines
    const { claim, finding } = makePairSharing(20, { line })
    const twoPlaces = {
      ...claim,
      locations: [...claim.locations, { file: "src/reader.ts", line: 400 }],
    }

    expect(findMatchingClaim({ finding: { ...finding, file }, claims: [twoPlaces] })?.claim).toBe(
      twoPlaces,
    )
  })

  it("prefers the claim that shares more words over a nearer one", () => {
    const nearer = makeClaim({ title: "Close the handle", description: "" })
    const closerInWords = makeClaim({ locations: [{ file: "src/reader.ts", line: 900 }] })

    expect(
      findMatchingClaim({ finding: makeFinding(), claims: [nearer, closerInWords] })?.claim,
    ).toBe(closerInWords)
  })

  it("prefers the nearer claim when both share the same words", () => {
    const farther = makeClaim({ locations: [{ file: "src/reader.ts", line: 104 }] })
    const nearer = makeClaim({ locations: [{ file: "src/reader.ts", line: 101 }] })

    expect(findMatchingClaim({ finding: makeFinding(), claims: [farther, nearer] })?.claim).toBe(
      nearer,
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
