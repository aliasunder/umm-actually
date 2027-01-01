import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { parse as parseYaml } from "yaml"
import { z } from "zod"
import {
  ACTION_INPUT_NAMES,
  ACTION_OUTPUT_NAMES,
  DEFAULT_DIFF_EXCLUDE_PATTERNS,
  parseConfig,
  validateInputs,
  type RawInputs,
} from "../config.js"

const actionManifestSchema = z.object({
  inputs: z.record(z.string(), z.object({ default: z.string().optional() })),
  outputs: z.record(z.string(), z.unknown()),
})

const readActionManifest = (): z.infer<typeof actionManifestSchema> => {
  return actionManifestSchema.parse(
    parseYaml(readFileSync(new URL("../../action.yml", import.meta.url), "utf8")),
  )
}

/** Every input action.yml declares, with its default ("" when it has none). */
const actionInputDefaults = (): Map<string, string> => {
  return new Map(
    Object.entries(readActionManifest().inputs).map(([inputName, input]) => [
      inputName,
      input.default ?? "",
    ]),
  )
}

/** Builds RawInputs the way main.ts collects them, reading each input by its
 *  action.yml name. The two required tokens get fixed test values. */
const rawInputsFrom = (valueOf: (inputName: string) => string): RawInputs => {
  const booleanOf = (inputName: string): boolean | undefined => {
    const value = valueOf(inputName)
    return value ? value === "true" : undefined
  }

  return {
    githubToken: "ghs_testtoken",
    openrouterApiKey: "sk-or-testkey",
    model: valueOf("model"),
    fallbackModel: valueOf("fallback_model"),
    requestTimeoutSeconds: valueOf("request_timeout_seconds"),
    reviewTimeoutSeconds: valueOf("review_timeout_seconds"),
    maxFindings: valueOf("max_findings"),
    severityThreshold: valueOf("severity_threshold"),
    conventionsFile: valueOf("conventions_file"),
    conventionsBudgetTokens: valueOf("conventions_budget_tokens"),
    phases: valueOf("phases"),
    contextBudgetTokens: valueOf("context_budget_tokens"),
    traceRelatedFiles: booleanOf("trace_related_files"),
    maxScanFiles: valueOf("max_scan_files"),
    maxScanBytes: valueOf("max_scan_bytes"),
    maxRelatedFiles: valueOf("max_related_files"),
    maxRelatedDocs: valueOf("max_related_docs"),
    priorityDocs: valueOf("priority_docs"),
    excludePaths: valueOf("exclude_paths"),
    diffExcludePaths: valueOf("diff_exclude_paths"),
    respectLinguistGenerated: booleanOf("respect_linguist_generated"),
    costSummary: booleanOf("cost_summary"),
    prNumberOverride: valueOf("pr_number"),
  }
}

const makeRawInputs = (overrides: Partial<RawInputs> = {}): RawInputs => ({
  githubToken: "ghs_testtoken",
  openrouterApiKey: "sk-or-testkey",
  model: "anthropic/claude-sonnet-4.6",
  fallbackModel: "",
  requestTimeoutSeconds: "600",
  reviewTimeoutSeconds: "",
  maxFindings: "",
  severityThreshold: "low",
  conventionsFile: "AGENTS.md",
  conventionsBudgetTokens: "8000",
  phases: "combined",
  contextBudgetTokens: "80000",
  traceRelatedFiles: true,
  maxScanFiles: "5000",
  maxScanBytes: "262144",
  maxRelatedFiles: "8",
  maxRelatedDocs: "4",
  priorityDocs: "README.md",
  excludePaths: "",
  diffExcludePaths: "",
  respectLinguistGenerated: true,
  costSummary: true,
  prNumberOverride: "",
  ...overrides,
})

describe("ACTION_INPUT_NAMES", () => {
  // Two swapped names would read each other's input without any error
  it("maps every config key to its own input", () => {
    expect(ACTION_INPUT_NAMES).toEqual({
      githubToken: "github_token",
      openrouterApiKey: "openrouter_api_key",
      model: "model",
      fallbackModel: "fallback_model",
      requestTimeoutSeconds: "request_timeout_seconds",
      reviewTimeoutSeconds: "review_timeout_seconds",
      maxFindings: "max_findings",
      severityThreshold: "severity_threshold",
      conventionsFile: "conventions_file",
      conventionsBudgetTokens: "conventions_budget_tokens",
      phases: "phases",
      contextBudgetTokens: "context_budget_tokens",
      traceRelatedFiles: "trace_related_files",
      maxScanFiles: "max_scan_files",
      maxScanBytes: "max_scan_bytes",
      maxRelatedFiles: "max_related_files",
      maxRelatedDocs: "max_related_docs",
      priorityDocs: "priority_docs",
      excludePaths: "exclude_paths",
      diffExcludePaths: "diff_exclude_paths",
      respectLinguistGenerated: "respect_linguist_generated",
      costSummary: "cost_summary",
      prNumberOverride: "pr_number",
    })
  })

  it("names exactly the inputs action.yml declares", () => {
    expect(Object.values(ACTION_INPUT_NAMES).toSorted()).toEqual(
      [...actionInputDefaults().keys()].toSorted(),
    )
  })
})

describe("ACTION_OUTPUT_NAMES", () => {
  // A renamed output reaches a workflow that reads it as an empty string, without any error
  it("maps every result key to its own output", () => {
    expect(ACTION_OUTPUT_NAMES).toEqual({
      findingsCount: "findings_count",
      reviewUrl: "review_url",
      modelUsed: "model_used",
      skippedReason: "skipped_reason",
    })
  })

  it("names exactly the outputs action.yml declares", () => {
    expect(Object.values(ACTION_OUTPUT_NAMES).toSorted()).toEqual(
      Object.keys(readActionManifest().outputs).toSorted(),
    )
  })
})

describe("parseConfig", () => {
  it("reads every input action.yml declares when building the default comparison", () => {
    const readInputNames = new Set<string>(["github_token", "openrouter_api_key"])

    rawInputsFrom((inputName) => {
      readInputNames.add(inputName)
      return ""
    })

    expect([...readInputNames].toSorted()).toEqual([...actionInputDefaults().keys()].toSorted())
  })

  it("treats every empty optional input as its action.yml default, except priority_docs", () => {
    const defaults = actionInputDefaults()

    const defaultOf = (inputName: string): string => {
      const defaultValue = defaults.get(inputName)

      if (defaultValue === undefined) throw new Error(`action.yml declares no input ${inputName}`)
      return defaultValue
    }

    const fromActionDefaults = parseConfig(rawInputsFrom(defaultOf))
    const fromEmptyInputs = parseConfig(rawInputsFrom(() => ""))

    // An empty priority_docs disables priority docs instead of selecting README.md
    expect(fromEmptyInputs).toEqual({ ...fromActionDefaults, priorityDocs: [] })
    expect(fromActionDefaults.priorityDocs).toEqual(["README.md"])
  })

  it("parses a full set of valid inputs into typed config", () => {
    const config = parseConfig(makeRawInputs())

    expect(config).toEqual({
      githubToken: "ghs_testtoken",
      openrouterApiKey: "sk-or-testkey",
      model: "anthropic/claude-sonnet-4.6",
      fallbackModel: null,
      requestTimeoutSeconds: 600,
      reviewTimeoutSeconds: 1500,
      maxFindings: undefined,
      severityThreshold: "low",
      conventionsFile: "AGENTS.md",
      conventionsBudgetTokens: 8000,
      phases: "combined",
      contextBudgetTokens: 80000,
      traceRelatedFiles: true,
      maxScanFiles: 5000,
      maxScanBytes: 262144,
      maxRelatedFiles: 8,
      maxRelatedDocs: 4,
      priorityDocs: ["README.md"],
      excludePaths: [],
      diffExcludePaths: {
        defaultPatterns: [
          "**/package-lock.json",
          "**/npm-shrinkwrap.json",
          "**/yarn.lock",
          "**/pnpm-lock.yaml",
          "**/bun.lock",
          "**/bun.lockb",
          "**/deno.lock",
          "**/composer.lock",
          "**/Cargo.lock",
          "**/Gemfile.lock",
          "**/poetry.lock",
          "**/uv.lock",
          "**/go.sum",
          "**/*.min.js",
          "**/*.min.css",
          "**/*.map",
        ],
        diffExcludePathPatterns: [],
      },
      respectLinguistGenerated: true,
      costSummary: true,
      prNumberOverride: undefined,
    })
  })

  it("keeps a configured fallback model", () => {
    const config = parseConfig(makeRawInputs({ fallbackModel: "z-ai/glm-5.3-flash:online" }))

    expect(config.fallbackModel).toBe("z-ai/glm-5.3-flash:online")
  })

  it.each(["1", "2400", "2147483"])("accepts review_timeout_seconds %s", (value) => {
    expect(parseConfig(makeRawInputs({ reviewTimeoutSeconds: value })).reviewTimeoutSeconds).toBe(
      Number(value),
    )
  })

  it.each(["0", "-1", "1.5", "never"])("rejects invalid review_timeout_seconds %s", (value) => {
    expect(() => parseConfig(makeRawInputs({ reviewTimeoutSeconds: value }))).toThrow(
      new Error(
        `invalid action inputs — review_timeout_seconds: "${value}" is not a positive integer`,
      ),
    )
  })

  it("rejects a review timeout beyond the timer limit", () => {
    expect(() => parseConfig(makeRawInputs({ reviewTimeoutSeconds: "2147484" }))).toThrow(
      new Error(
        'invalid action inputs — review_timeout_seconds: "2147484" exceeds the 2147483-second cap (2^31−1 ms timer limit)',
      ),
    )
  })

  it("passes a false cost_summary through unchanged", () => {
    // Booleans arrive pre-parsed from getBooleanInput — the schema must not
    // coerce them (a truthiness bug here would flip false back to true)
    const config = parseConfig(makeRawInputs({ costSummary: false }))

    expect(config.costSummary).toBe(false)
  })

  it("parses a provided max_findings into a number", () => {
    const config = parseConfig(makeRawInputs({ maxFindings: "5" }))

    expect(config.maxFindings).toBe(5)
  })

  it("rejects a zero max_findings", () => {
    expect(() => parseConfig(makeRawInputs({ maxFindings: "0" }))).toThrow(
      new Error('invalid action inputs — max_findings: "0" is not a positive integer'),
    )
  })

  it("rejects a non-numeric max_findings", () => {
    expect(() => parseConfig(makeRawInputs({ maxFindings: "many" }))).toThrow(
      new Error('invalid action inputs — max_findings: "many" is not a positive integer'),
    )
  })

  it("falls back to GLM 5.3 Flash with the DeepSeek fallback when model and fallback_model are empty", () => {
    const { model, fallbackModel } = parseConfig(makeRawInputs({ model: "", fallbackModel: "" }))

    expect({ model, fallbackModel }).toEqual({
      model: "z-ai/glm-5.3-flash",
      fallbackModel: "deepseek/deepseek-v4.1-flash-1214",
    })
  })

  it.each([
    "z-ai/glm-5.3-flash",
    "z-ai/glm-5.3-flash:online",
    "z-ai/glm-5.3-flash:floor",
    "z-ai/glm-5.3-flash:nitro",
    "z-ai/glm-5.3-flash:exacto",
    "z-ai/glm-5.3-flash:online:floor",
    "Z-AI/GLM-5.3-Flash",
  ])("gives the default model %s the default fallback for an empty fallback_model", (model) => {
    const config = parseConfig(makeRawInputs({ model, fallbackModel: "" }))

    expect(config.fallbackModel).toBe("deepseek/deepseek-v4.1-flash-1214")
  })

  it.each([
    "anthropic/claude-sonnet-4.6",
    "deepseek/deepseek-v4.1-flash-1214",
    "z-ai/glm-5.3",
    "z-ai/glm-5.3-flash:tee",
    "z-ai/glm-5.3-flash:batch",
    "z-ai/glm-5.3-flash:tee:online",
  ])("gives another model, %s, no fallback for an empty fallback_model", (model) => {
    const config = parseConfig(makeRawInputs({ model, fallbackModel: "" }))

    expect(config.fallbackModel).toBeNull()
  })

  it.each([
    { label: "the default model", model: "" },
    { label: "another model", model: "anthropic/claude-sonnet-4.6" },
  ])("reads fallback_model none as no fallback behind $label", ({ model }) => {
    const config = parseConfig(makeRawInputs({ model, fallbackModel: "none" }))

    expect(config.fallbackModel).toBeNull()
  })

  it("keeps a named fallback behind the default model", () => {
    const config = parseConfig(
      makeRawInputs({ model: "", fallbackModel: "anthropic/claude-sonnet-4.6" }),
    )

    expect(config.fallbackModel).toBe("anthropic/claude-sonnet-4.6")
  })

  it("falls back to 900 for an empty request_timeout_seconds", () => {
    // Workflows wiring a bare unset repo variable pass "" — that must mean
    // "use the default", not a validation failure
    const config = parseConfig(makeRawInputs({ requestTimeoutSeconds: "" }))

    expect(config.requestTimeoutSeconds).toBe(900)
  })

  it("falls back to 8000 for an empty conventions_budget_tokens", () => {
    const config = parseConfig(makeRawInputs({ conventionsBudgetTokens: "" }))

    expect(config.conventionsBudgetTokens).toBe(8000)
  })

  it("falls back to combined for an empty phases", () => {
    const config = parseConfig(makeRawInputs({ phases: "" }))

    expect(config.phases).toBe("combined")
  })

  it.each(["combined", "parallel", "sequential"])("accepts phases %s", (value) => {
    expect(parseConfig(makeRawInputs({ phases: value })).phases).toBe(value)
  })

  it("rejects an unknown phases value, listing the valid modes", () => {
    expect(() => parseConfig(makeRawInputs({ phases: "correctness,tests" }))).toThrow(
      new Error(
        'invalid action inputs — phases: "correctness,tests" is not one of combined | parallel | sequential',
      ),
    )
  })

  it("rejects a zero request_timeout_seconds", () => {
    expect(() => parseConfig(makeRawInputs({ requestTimeoutSeconds: "0" }))).toThrow(
      new Error('invalid action inputs — request_timeout_seconds: "0" is not a positive integer'),
    )
  })

  it("accepts a request_timeout_seconds at the timer-cap ceiling", () => {
    const config = parseConfig(makeRawInputs({ requestTimeoutSeconds: "2147483" }))

    expect(config.requestTimeoutSeconds).toBe(2147483)
  })

  it("rejects a request_timeout_seconds whose milliseconds exceed the timer cap", () => {
    expect(() => parseConfig(makeRawInputs({ requestTimeoutSeconds: "2147484" }))).toThrow(
      new Error(
        'invalid action inputs — request_timeout_seconds: "2147484" exceeds the 2147483-second cap (2^31−1 ms timer limit)',
      ),
    )
  })

  it("passes a false trace_related_files through unchanged", () => {
    const config = parseConfig(makeRawInputs({ traceRelatedFiles: false }))

    expect(config.traceRelatedFiles).toBe(false)
  })

  it("rejects an empty openrouter_api_key", () => {
    expect(() => parseConfig(makeRawInputs({ openrouterApiKey: "" }))).toThrow(
      new Error("invalid action inputs — openrouter_api_key: a value is required"),
    )
  })

  // The whole message is compared, so one that repeated the key would fail
  it.each([
    { label: "line feed", key: "sk-or-first\nsecond" },
    { label: "carriage return", key: "sk-or-first\rsecond" },
    { label: "tab", key: "sk-or-first\tsecond" },
    { label: "space", key: "sk-or-first second" },
  ])("rejects an openrouter_api_key with a $label inside, without repeating it", ({ key }) => {
    expect(() => parseConfig(makeRawInputs({ openrouterApiKey: key }))).toThrow(
      new Error(
        "invalid action inputs — openrouter_api_key: must not contain spaces or line breaks",
      ),
    )
  })

  it("rejects an empty github_token", () => {
    expect(() => parseConfig(makeRawInputs({ githubToken: "" }))).toThrow(
      new Error("invalid action inputs — github_token: a value is required"),
    )
  })

  it.each(["critical", "high", "medium", "low"])("accepts severity_threshold %s", (value) => {
    expect(parseConfig(makeRawInputs({ severityThreshold: value })).severityThreshold).toBe(value)
  })

  it.each(["/AGENTS.md", "./AGENTS.md", "AGENTS.md"])(
    "normalizes conventions_file %s to AGENTS.md",
    (value) => {
      const config = parseConfig(makeRawInputs({ conventionsFile: value }))

      expect(config.conventionsFile).toBe("AGENTS.md")
    },
  )

  it("keeps the ../ of a conventions_file that points outside the repository", () => {
    const config = parseConfig(makeRawInputs({ conventionsFile: "../AGENTS.md" }))

    expect(config.conventionsFile).toBe("../AGENTS.md")
  })

  it.each([
    { value: "/", normalizedValue: "" },
    { value: ".", normalizedValue: "." },
  ])(
    "does not replace conventions_file $value, which names no file, with the default",
    ({ value, normalizedValue }) => {
      const config = parseConfig(makeRawInputs({ conventionsFile: value }))

      expect(config.conventionsFile).toBe(normalizedValue)
    },
  )

  it("falls back to low for an empty severity_threshold", () => {
    const config = parseConfig(makeRawInputs({ severityThreshold: "" }))

    expect(config.severityThreshold).toBe("low")
  })

  it("rejects an unknown severity_threshold, listing the valid severities", () => {
    expect(() => parseConfig(makeRawInputs({ severityThreshold: "extreme" }))).toThrow(
      new Error(
        'invalid action inputs — severity_threshold: "extreme" is not one of critical | high | medium | low',
      ),
    )
  })

  it("parses a provided pr_number override into a number", () => {
    const config = parseConfig(makeRawInputs({ prNumberOverride: "12" }))

    expect(config.prNumberOverride).toBe(12)
  })

  // A camelCase-to-snake_case conversion would name this one pr_number_override
  it("rejects a non-numeric pr_number", () => {
    expect(() => parseConfig(makeRawInputs({ prNumberOverride: "latest" }))).toThrow(
      new Error('invalid action inputs — pr_number: "latest" is not a positive integer'),
    )
  })

  it("parses comma-separated priority_docs into an array", () => {
    const config = parseConfig(
      makeRawInputs({ priorityDocs: "README.md, CHANGELOG.md, docs/guide.md" }),
    )

    expect(config.priorityDocs).toEqual(["README.md", "CHANGELOG.md", "docs/guide.md"])
  })

  it("parses empty priority_docs as empty array", () => {
    const config = parseConfig(makeRawInputs({ priorityDocs: "" }))

    expect(config.priorityDocs).toEqual([])
  })

  it("trims whitespace and filters empty segments from priority_docs", () => {
    const config = parseConfig(makeRawInputs({ priorityDocs: "README.md, , CHANGELOG.md," }))

    expect(config.priorityDocs).toEqual(["README.md", "CHANGELOG.md"])
  })

  it("normalizes leading slashes and ./ prefixes in priority_docs entries", () => {
    const config = parseConfig(makeRawInputs({ priorityDocs: "/README.md, ./docs/guide.md" }))

    expect(config.priorityDocs).toEqual(["README.md", "docs/guide.md"])
  })

  it("parses comma-separated exclude_paths into an array", () => {
    const config = parseConfig(makeRawInputs({ excludePaths: "evals, fixtures, __snapshots__" }))

    expect(config.excludePaths).toEqual(["evals", "fixtures", "__snapshots__"])
  })

  it("parses empty exclude_paths as empty array", () => {
    const config = parseConfig(makeRawInputs({ excludePaths: "" }))

    expect(config.excludePaths).toEqual([])
  })

  it("trims whitespace and filters empty segments from exclude_paths", () => {
    const config = parseConfig(makeRawInputs({ excludePaths: "evals, , __snapshots__," }))

    expect(config.excludePaths).toEqual(["evals", "__snapshots__"])
  })

  it("strips trailing slashes from exclude_paths entries", () => {
    const config = parseConfig(makeRawInputs({ excludePaths: "evals/, fixtures//" }))

    expect(config.excludePaths).toEqual(["evals", "fixtures"])
  })

  it("normalizes leading slashes and ./ prefixes in exclude_paths entries", () => {
    const config = parseConfig(
      makeRawInputs({ excludePaths: "/evals, ./fixtures, ./nested/deep/" }),
    )

    expect(config.excludePaths).toEqual(["evals", "fixtures", "nested/deep"])
  })

  it("extends the default diff_exclude_paths list with supplied patterns", () => {
    const config = parseConfig(makeRawInputs({ diffExcludePaths: "evals/**, **/*.snap" }))

    expect(config.diffExcludePaths.diffExcludePathPatterns).toEqual(["evals/**", "**/*.snap"])
    // The behavioral claim is tier preservation — supplied patterns must not
    // replace the built-in list, so identity with the constant is the spec
    expect(config.diffExcludePaths.defaultPatterns).toEqual(DEFAULT_DIFF_EXCLUDE_PATTERNS)
  })

  it("disables the default list with a leading none", () => {
    const config = parseConfig(makeRawInputs({ diffExcludePaths: "none" }))

    expect(config.diffExcludePaths).toEqual({
      defaultPatterns: [],
      diffExcludePathPatterns: [],
    })
  })

  it("replaces the default list via none followed by patterns", () => {
    const config = parseConfig(makeRawInputs({ diffExcludePaths: "none, evals/**" }))

    expect(config.diffExcludePaths).toEqual({
      defaultPatterns: [],
      diffExcludePathPatterns: ["evals/**"],
    })
  })

  it("rejects a non-leading none in diff_exclude_paths", () => {
    expect(() => parseConfig(makeRawInputs({ diffExcludePaths: "evals/**, none" }))).toThrow(
      new Error(
        'invalid action inputs — diff_exclude_paths: "none" disables the default list only in leading position — move it first or remove it',
      ),
    )
  })

  it("normalizes diff_exclude_paths pattern spellings", () => {
    const config = parseConfig(
      makeRawInputs({ diffExcludePaths: "/evals, ./fixtures/, generated//" }),
    )

    expect(config.diffExcludePaths.diffExcludePathPatterns).toEqual([
      "evals",
      "fixtures",
      "generated",
    ])
  })

  it("rejects a diff_exclude_paths pattern over the wildcard cap", () => {
    expect(() => parseConfig(makeRawInputs({ diffExcludePaths: "*a*a*a*b" }))).toThrow(
      new Error(
        'invalid action inputs — diff_exclude_paths: pattern(s) exceed the wildcard cap (at most 2 "*" per path segment; "**" segments exempt): *a*a*a*b',
      ),
    )
  })

  it("passes a false respect_linguist_generated through unchanged", () => {
    const config = parseConfig(makeRawInputs({ respectLinguistGenerated: false }))

    expect(config.respectLinguistGenerated).toBe(false)
  })

  it("rejects a zero max_related_files", () => {
    expect(() => parseConfig(makeRawInputs({ maxRelatedFiles: "0" }))).toThrow(
      new Error('invalid action inputs — max_related_files: "0" is not a positive integer'),
    )
  })

  it("rejects a zero conventions_budget_tokens", () => {
    expect(() => parseConfig(makeRawInputs({ conventionsBudgetTokens: "0" }))).toThrow(
      new Error('invalid action inputs — conventions_budget_tokens: "0" is not a positive integer'),
    )
  })

  it("rejects a zero context_budget_tokens", () => {
    expect(() => parseConfig(makeRawInputs({ contextBudgetTokens: "0" }))).toThrow(
      new Error('invalid action inputs — context_budget_tokens: "0" is not a positive integer'),
    )
  })

  it("rejects a zero max_scan_files", () => {
    expect(() => parseConfig(makeRawInputs({ maxScanFiles: "0" }))).toThrow(
      new Error('invalid action inputs — max_scan_files: "0" is not a positive integer'),
    )
  })

  it("rejects a zero max_scan_bytes", () => {
    expect(() => parseConfig(makeRawInputs({ maxScanBytes: "0" }))).toThrow(
      new Error('invalid action inputs — max_scan_bytes: "0" is not a positive integer'),
    )
  })

  it("rejects a zero max_related_docs", () => {
    expect(() => parseConfig(makeRawInputs({ maxRelatedDocs: "0" }))).toThrow(
      new Error('invalid action inputs — max_related_docs: "0" is not a positive integer'),
    )
  })

  it("aggregates multiple input errors into one message", () => {
    expect(() => parseConfig(makeRawInputs({ githubToken: "", maxFindings: "-1" }))).toThrow(
      new Error(
        'invalid action inputs — github_token: a value is required; max_findings: "-1" is not a positive integer',
      ),
    )
  })
})

describe("validateInputs", () => {
  it("returns the config parseConfig returns when every input is valid", () => {
    const rawInputs = makeRawInputs()

    expect(validateInputs(rawInputs)).toEqual({ status: "valid", config: parseConfig(rawInputs) })
  })

  it("lists every problem under its input's name instead of throwing", () => {
    expect(
      validateInputs(makeRawInputs({ contextBudgetTokens: "abc", phases: "paralel" })),
    ).toEqual({
      status: "invalid",
      problems: [
        'phases: "paralel" is not one of combined | parallel | sequential',
        'context_budget_tokens: "abc" is not a positive integer',
      ],
    })
  })

  it.each([
    { text: "false", value: false },
    { text: "False", value: false },
    { text: "true", value: true },
    { text: "", value: true },
  ])('reads the boolean text "$text" as $value', ({ text, value }) => {
    const rawInputs = makeRawInputs({
      traceRelatedFiles: text,
      respectLinguistGenerated: text,
      costSummary: text,
    })

    expect(parseConfig(rawInputs)).toMatchObject({
      traceRelatedFiles: value,
      respectLinguistGenerated: value,
      costSummary: value,
    })
  })

  it("refuses boolean text that is neither true nor false", () => {
    expect(validateInputs(makeRawInputs({ traceRelatedFiles: "yes" }))).toEqual({
      status: "invalid",
      problems: ['trace_related_files: "yes" is not true or false'],
    })
  })
})
