import { describe, expect, it, vi } from "vitest"
import { listArchives, renderArchive, searchArchives, type Archive } from "../archive-store.js"
import { createTokenCache, parseSnippet } from "../snippets.js"

const makeArchive = (id: string, title: string): Archive => {
  return { id, title, sizeBytes: 10, archivedAt: "2026-01-02" }
}

describe("searchArchives", () => {
  it("returns only the archives whose title holds the text", () => {
    const archives = [makeArchive("a", "Weekly report"), makeArchive("b", "Yearly report")]

    expect(searchArchives(archives, "report")).toEqual(archives)
  })
})

describe("listArchives", () => {
  it("returns the first archives up to the limit", () => {
    const archives = [makeArchive("a", "One"), makeArchive("b", "Two"), makeArchive("c", "Three")]

    expect(listArchives(archives, 2)).toEqual([makeArchive("a", "One"), makeArchive("b", "Two")])
  })
})

describe("renderArchive", () => {
  it("renders the title and id when compact", () => {
    expect(renderArchive(makeArchive("a", "One"), true)).toBe("One (a)")
  })
})

describe("createTokenCache", () => {
  it("renews the token once it expires and hands callers the new value", async () => {
    const clock = { nowMs: 0 }
    const fetchToken = vi.fn(async () => ({ value: "token", expiresAtMs: clock.nowMs + 100 }))
    const getToken = createTokenCache(fetchToken, () => clock.nowMs)

    await getToken()
    clock.nowMs = 200
    const token = await getToken()

    expect(token).toBe("token")
  })
})

describe("parseSnippet", () => {
  it("splits a fenced block into language and code", () => {
    expect(parseSnippet("```ts\nrun()\n```")).toEqual({ language: "ts", code: "run()" })
  })
})
