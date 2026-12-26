import { describe, expect, it } from "vitest"
import { formatProgressLabel, formatSizeLabel } from "../size-label.js"

describe("formatSizeLabel", () => {
  it("rounds a partial kilobyte up", () => {
    expect(formatSizeLabel(1500)).toBe("2 kB")
  })

  it("labels an empty file", () => {
    expect(formatSizeLabel(0)).toBe("0 kB")
  })
})

describe("formatProgressLabel", () => {
  it("counts the finished files", () => {
    expect(formatProgressLabel(3, 10)).toContain("3 of 10")
  })

  it("says when there is nothing to do", () => {
    expect(formatProgressLabel(0, 0)).toBe("no files")
  })
})
