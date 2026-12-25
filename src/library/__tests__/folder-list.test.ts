import { describe, expect, it } from "vitest"
import { folderLabel, listFiles, mergeFiles, pinFile } from "../folder-list.js"

const folders = [
  { path: "/library", files: ["index.md"] },
  { path: "/library/travel", files: ["kyoto.md", "lisbon.md"] },
  { path: "/private", files: ["diary.md"] },
]

describe("listFiles", () => {
  it("lists nothing for a folder outside the root", () => {
    expect(listFiles(folders, "/library", "/private")).toEqual([])
    expect(listFiles(folders, "/library", "/library/travel").length).toBeGreaterThan(0)
  })

  it("lists the files of a folder", () => {
    expect(listFiles(folders, "/library", "/library/travel")[0]).toBeTruthy()
  })
})

describe("folderLabel", () => {
  it.each([
    { label: "the root", path: "/library", expected: "Library" },
    { label: "a folder", path: "/library/travel", expected: "travel" },
  ])("names $label", ({ path, expected }) => {
    expect(folderLabel("/library", path)).toBe(expected)
  })
})

describe("pinFile", () => {
  it("puts a file at the start", () => {
    expect(pinFile(["a.md", "b.md"], "b.md", "start")).toEqual(["b.md", "a.md"])
  })
})

describe("mergeFiles", () => {
  it("keeps each file once", () => {
    mergeFiles(["a.md"], [])
    expect(mergeFiles(["a.md", "b.md"], ["b.md", "c.md"])).toEqual(["a.md", "b.md", "c.md"])
  })
})
