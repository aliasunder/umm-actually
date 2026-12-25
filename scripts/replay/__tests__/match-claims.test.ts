import { describe, expect, it } from "vitest"
import { findMatchingClaim } from "../match-claims.js"
import type { Claim } from "../replay-files.js"

const makeClaim = (overrides: Partial<Claim> = {}): Claim => ({
  caseId: "case-01",
  label: "valid",
  title: "Close the handle when parsing throws",
  description: "The reader keeps its file open.",
  category: "correctness",
  severity: "medium",
  confidence: "high",
  foundIn: [],
  locations: [{ file: "src/reader.ts", line: 100 }],
  ...overrides,
})

const makeFinding = (
  overrides: Partial<Parameters<typeof findMatchingClaim>[0]["finding"]> = {},
) => ({
  file: "src/reader.ts",
  line: 100,
  title: "Unrelated wording entirely",
  description: "Nothing shared here.",
  ...overrides,
})

describe("findMatchingClaim", () => {
  it("matches a finding 5 lines from a claim whatever its words", () => {
    const claim = makeClaim()

    expect(findMatchingClaim({ finding: makeFinding({ line: 105 }), claims: [claim] })).toEqual({
      claim,
      ambiguous: false,
    })
  })

  it("does not match a finding 6 lines away with different words", () => {
    expect(
      findMatchingClaim({ finding: makeFinding({ line: 106 }), claims: [makeClaim()] }),
    ).toBeUndefined()
  })

  it.each([
    { label: "15 lines away and 3 of 10 words shared", line: 115, sharedWords: 3, matches: true },
    { label: "15 lines away and 2 of 10 words shared", line: 115, sharedWords: 2, matches: false },
    { label: "16 lines away and 3 of 10 words shared", line: 116, sharedWords: 3, matches: false },
  ])("nearby rule: $label", ({ line, sharedWords, matches }) => {
    const claimWords = ["one", "two", "three"]
    const otherWords = ["four", "five", "six", "seven", "eight", "nine", "ten"]
    // The titles share nothing, so only the joined text can match
    const claim = makeClaim({ title: "alpha", description: claimWords.join(" ") })
    const shared = claimWords.slice(0, sharedWords)
    const distinctWordTotal = 10
    const fillerCount = distinctWordTotal - claimWords.length - 1 - 1
    const finding = makeFinding({
      line,
      title: "beta",
      description: [...shared, ...otherWords.slice(0, fillerCount)].join(" "),
    })

    expect(findMatchingClaim({ finding, claims: [claim] })?.claim === claim).toBe(matches)
  })

  it("matches a title sharing half of its words at any distance in the file", () => {
    const claim = makeClaim({
      title: "Close handle parsing",
      description: "alpha beta gamma delta",
    })
    const finding = makeFinding({ line: 900, title: "Close handle reading" })

    expect(findMatchingClaim({ finding, claims: [claim] })?.claim).toBe(claim)
  })

  it("does not match a title sharing under half of its words far away", () => {
    const claim = makeClaim({
      title: "Close handle parsing",
      description: "alpha beta gamma delta",
    })
    const finding = makeFinding({ line: 900, title: "Close reading early" })

    expect(findMatchingClaim({ finding, claims: [claim] })).toBeUndefined()
  })

  it("does not match the same title and line in another file", () => {
    const claim = makeClaim()
    const finding = makeFinding({ file: "src/writer.ts", title: claim.title })

    expect(findMatchingClaim({ finding, claims: [claim] })).toBeUndefined()
  })

  it("matches a path the model wrote with a leading ./", () => {
    const claim = makeClaim()
    const finding = makeFinding({ file: "./src/reader.ts" })

    expect(findMatchingClaim({ finding, claims: [claim] })?.claim).toBe(claim)
  })

  it("uses the nearest of a claim's locations", () => {
    const claim = makeClaim({
      locations: [
        { file: "src/reader.ts", line: 10 },
        { file: "src/reader.ts", line: 400 },
      ],
    })

    expect(findMatchingClaim({ finding: makeFinding({ line: 402 }), claims: [claim] })?.claim).toBe(
      claim,
    )
  })

  it("prefers the claim that shares more words over a nearer one", () => {
    const nearer = makeClaim({ title: "Rename the helper", description: "Its name misleads." })
    const closerInWords = makeClaim({ locations: [{ file: "src/reader.ts", line: 104 }] })
    const finding = makeFinding({ title: "Close the handle after parsing throws" })

    expect(findMatchingClaim({ finding, claims: [nearer, closerInWords] })?.claim).toBe(
      closerInWords,
    )
  })

  it("prefers the nearer claim when both share the same words", () => {
    const farther = makeClaim({ locations: [{ file: "src/reader.ts", line: 104 }] })
    const nearer = makeClaim({ locations: [{ file: "src/reader.ts", line: 101 }] })

    expect(findMatchingClaim({ finding: makeFinding(), claims: [farther, nearer] })?.claim).toBe(
      nearer,
    )
  })

  it("marks a match ambiguous when a claim with another label is in range", () => {
    const valid = makeClaim()
    const rebutted = makeClaim({ label: "rebutted", title: "Rename the helper", description: "" })
    const finding = makeFinding({ title: valid.title })

    expect(findMatchingClaim({ finding, claims: [rebutted, valid] })).toEqual({
      claim: valid,
      ambiguous: true,
    })
  })
})
