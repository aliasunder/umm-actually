import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"
import { readConfigurations } from "../replay-files.js"

const writeJsonFile = (value: unknown): string => {
  const folder = mkdtempSync(join(tmpdir(), "umm-actually-replay-files-"))
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
  const path = join(folder, "configurations.json")
  writeFileSync(path, JSON.stringify(value))
  return path
}

describe("readConfigurations", () => {
  it("reads configurations by their input names", () => {
    const configurations = [
      { name: "main", inputs: { model: "vendor/model", phases: "parallel", maxFindings: "5" } },
    ]

    expect(readConfigurations(writeJsonFile(configurations))).toEqual(configurations)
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
