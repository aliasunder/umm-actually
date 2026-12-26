import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"
import {
  readCaseFile,
  readConfigurations,
  readSavedRun,
  selectCases,
  type CaseFile,
  type CaseResult,
  type ReviewCase,
} from "../replay-files.js"

const writeTextFile = (text: string): string => {
  const folder = mkdtempSync(join(tmpdir(), "umm-actually-replay-files-"))
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
  const path = join(folder, "configurations.json")
  writeFileSync(path, text)
  return path
}

const writeJsonFile = (value: unknown): string => writeTextFile(JSON.stringify(value))

const makeCase = (id: string): ReviewCase => ({
  id,
  repositoryUrl: "https://example.com/repository.git",
  prNumber: 1,
  title: "Title",
  body: null,
  headRef: "feature",
  baseRef: "main",
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
})

describe("readCaseFile", () => {
  it("refuses two cases with one id, which would overwrite each other's results", () => {
    const reviewCase = makeCase("case-01")
    const path = writeJsonFile({ inputs: {}, cases: [reviewCase, reviewCase] })

    expect(() => readCaseFile(path)).toThrow(
      new Error(`${path} is not in the expected format:\n✖ two cases share an id\n  → at cases`),
    )
  })
})

describe("selectCases", () => {
  const caseFile: CaseFile = {
    inputs: { contextBudgetTokens: "200000" },
    cases: [makeCase("case-01"), makeCase("case-02"), makeCase("case-03")],
  }

  it.each([
    { label: "ids in another order", caseIdList: "case-03,case-01" },
    { label: "spaces around the ids", caseIdList: " case-01 , case-03 " },
    { label: "an id named twice", caseIdList: "case-01,case-03,case-01" },
  ])("keeps the named cases once each, in the file's order, given $label", ({ caseIdList }) => {
    expect(selectCases(caseFile, caseIdList)).toEqual({
      inputs: { contextBudgetTokens: "200000" },
      cases: [makeCase("case-01"), makeCase("case-03")],
    })
  })

  it.each([
    { label: "an empty list", caseIdList: "" },
    { label: "a list of spaces", caseIdList: "  " },
  ])("keeps every case given $label, which the workflow passes by default", ({ caseIdList }) => {
    expect(selectCases(caseFile, caseIdList)).toEqual(caseFile)
  })

  it.each([
    {
      label: "an unknown id",
      caseIdList: "case-01,case-99",
      message: 'no case named "case-99"; the case file holds case-01, case-02, case-03',
    },
    {
      label: "two unknown ids",
      caseIdList: "case-98,case-02,case-99",
      message: 'no case named "case-98", "case-99"; the case file holds case-01, case-02, case-03',
    },
    {
      label: "a stray comma",
      caseIdList: "case-01,",
      message: 'no case named ""; the case file holds case-01, case-02, case-03',
    },
  ])("refuses $label, which would replay another set than the one asked for", (testCase) => {
    expect(() => selectCases(caseFile, testCase.caseIdList)).toThrow(new Error(testCase.message))
  })
})

describe("readConfigurations", () => {
  it("reads configurations by their input names", () => {
    const configurations = [
      { name: "main", inputs: { model: "vendor/model", phases: "parallel", maxFindings: "5" } },
    ]

    expect(readConfigurations(writeJsonFile(configurations))).toEqual(configurations)
  })

  it("names the file when it is not JSON", () => {
    const path = writeTextFile("not json")

    expect(() => readConfigurations(path)).toThrow(`${path} is not valid JSON: [SyntaxError]: `)
  })

  it.each([
    {
      label: "no model",
      inputs: { phases: "parallel" },
      problem: "✖ Invalid input: expected string, received undefined\n  → at [0].inputs.model",
    },
    {
      label: "no phases",
      inputs: { model: "vendor/model" },
      problem: "✖ Invalid input: expected string, received undefined\n  → at [0].inputs.phases",
    },
    {
      label: "an unknown input",
      inputs: { model: "vendor/model", phases: "parallel", context_budget_tokens: "5" },
      problem: '✖ Unrecognized key: "context_budget_tokens"\n  → at [0].inputs',
    },
  ])("refuses a configuration with $label", ({ inputs, problem }) => {
    const path = writeJsonFile([{ name: "main", inputs }])

    expect(() => readConfigurations(path)).toThrow(
      new Error(`${path} is not in the expected format:\n${problem}`),
    )
  })
})

describe("readSavedRun", () => {
  const makeResult = (configuration: string, caseId: string): CaseResult => ({
    configuration,
    inputs: { model: "vendor/model", phases: "combined" },
    engineCommit: "abc",
    engineTree: "tree",
    caseId,
    caseHash: "hash",
    outcome: { status: "reviewed" },
    findings: [],
    unidentifiedCommentCount: 0,
    attempts: [],
    durationMs: 1,
  })
  const saveResults = (results: CaseResult[]): string => {
    const folder = mkdtempSync(join(tmpdir(), "umm-actually-saved-run-"))
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
    results.forEach((result, index) => {
      writeFileSync(join(folder, `${index}.json`), JSON.stringify(result))
    })
    return folder
  }

  it("reads the results of one run", () => {
    const results = [makeResult("main", "case-01"), makeResult("main", "case-02")]

    expect(readSavedRun(saveResults(results))).toEqual({ configuration: "main", results })
  })

  it.each([
    { label: "two runs", results: [makeResult("main", "case-01"), makeResult("other", "case-01")] },
    { label: "no result", results: [] },
  ])("refuses a folder holding $label", ({ results }) => {
    const folder = saveResults(results)

    expect(() => readSavedRun(folder)).toThrow(
      new Error(`${folder} must hold the results of exactly one run`),
    )
  })
})
