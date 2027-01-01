import { hasExcessiveWildcards } from "./diff/exclusion.js"
import {
  DEFAULT_FALLBACK_MODEL,
  DEFAULT_MODEL,
  matchesDefaultModel,
} from "./openrouter/default-models.js"
import { FINDING_SEVERITIES } from "./review/finding.js"
import { PHASE_MODES } from "./review/phases.js"
import { normalizeWorkspacePath } from "./review/workspace-path.js"
import { z } from "zod"

const parsePositiveInteger = (value: string, ctx: z.RefinementCtx): number => {
  const parsed = Number(value)

  if (!Number.isInteger(parsed) || parsed <= 0) {
    ctx.addIssue({
      code: "custom",
      message: `"${value}" is not a positive integer`,
    })
    return z.NEVER
  }
  return parsed
}

/** Empty string means "not provided"; anything else must parse as a positive integer. */
const optionalPositiveInteger = z.string().transform((value, ctx) => {
  return value ? parsePositiveInteger(value, ctx) : undefined
})

// An empty string means "not provided". A workflow wiring an unset repo
// variable passes "", and that must select the input's default rather than
// fail.
// - action.yml states the same defaults, and a config.test.ts test fails when
//   the two drift apart.
// - fallback_model is the exception. Its default depends on the model, so
//   action.yml leaves it empty.

const positiveIntegerOrDefault = (defaultValue: number) => {
  return z.string().transform((value, ctx) => {
    return value ? parsePositiveInteger(value, ctx) : defaultValue
  })
}

const oneOfOrDefault = <Option extends string>(
  options: ReadonlyArray<Option>,
  defaultOption: NoInfer<Option>,
) => {
  return z
    .string()
    .transform((value) => value || defaultOption)
    .pipe(
      z.enum(options, {
        error: ({ input }) => `"${String(input)}" is not one of ${options.join(" | ")}`,
      }),
    )
}

/** The text a boolean input accepts, in any letter case. */
const booleanText = z.stringbool({ truthy: ["true"], falsy: ["false"] })

/** A boolean arrives parsed from a workflow (see RawInputs) and as text from a
 *  comment on the PR. An empty one is `undefined` from a workflow and `""` from a
 *  comment. */
const booleanOrDefault = (defaultValue: boolean) => {
  return z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === "") return defaultValue
      if (typeof value === "boolean") return value

      const parsed = booleanText.safeParse(value)

      if (!parsed.success) {
        ctx.addIssue({ code: "custom", message: `"${value}" is not true or false` })
        return z.NEVER
      }
      return parsed.data
    })
}

/** Ceiling that keeps seconds × 1000 within the 2^31−1 ms timer cap.
 *  Beyond it, setTimeout clamps the delay to 1 ms and every request
 *  would time out instantly. https://nodejs.org/api/timers.html#settimeoutcallback-delay-args */
const maxTimeoutSeconds = Math.floor((2 ** 31 - 1) / 1000)

const timerSafeSeconds = (defaultSeconds: number) => {
  return z.string().transform((value, ctx) => {
    if (!value) return defaultSeconds

    const parsed = parsePositiveInteger(value, ctx)

    if (parsed > maxTimeoutSeconds) {
      ctx.addIssue({
        code: "custom",
        message: `"${value}" exceeds the ${maxTimeoutSeconds}-second cap (2^31−1 ms timer limit)`,
      })
      return z.NEVER
    }
    return parsed
  })
}

/**
 * Built-in diff exclusions — the file classes GitHub's linguist auto-collapses
 * via rules no .gitattributes entry expresses (ecosystem lockfiles, minified
 * sources, source maps). Snapshots are deliberately absent: linguist has no
 * snapshot rule and GitHub renders them expanded, so repos opt them out via
 * .gitattributes linguist-generated entries or the diff_exclude_paths input.
 */
export const DEFAULT_DIFF_EXCLUDE_PATTERNS = [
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
]

type DiffExcludeConfig = {
  /** The built-in list, or empty when a leading "none" disabled it. Kept
   *  separate: a negated gitattributes entry exempts a file from this tier
   *  but never from diff_exclude_paths patterns. */
  defaultPatterns: string[]
  diffExcludePathPatterns: string[]
}

/** Parses the diff_exclude_paths action input. A leading "none" disables
 *  the built-in default list; additional patterns extend whatever base
 *  survives. An empty input keeps the full default list. */
const diffExcludePathsInput = z.string().transform((value, ctx): DiffExcludeConfig => {
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)

  const defaultsDisabled = entries[0] === "none"
  const patternEntries = defaultsDisabled ? entries.slice(1) : entries

  if (patternEntries.includes("none")) {
    ctx.addIssue({
      code: "custom",
      message:
        '"none" disables the default list only in leading position — move it first or remove it',
    })
    return z.NEVER
  }

  // normalizeWorkspacePath("") yields "." — strip it alongside empty entries
  const diffExcludePathPatterns = patternEntries
    .map(normalizeWorkspacePath)
    .filter((pattern) => pattern !== "" && pattern !== ".")

  const unsafePatterns = diffExcludePathPatterns.filter(hasExcessiveWildcards)

  if (unsafePatterns.length > 0) {
    ctx.addIssue({
      code: "custom",
      message: `pattern(s) exceed the wildcard cap (at most 2 "*" per path segment; "**" segments exempt): ${unsafePatterns.join(", ")}`,
    })
    return z.NEVER
  }

  return {
    defaultPatterns: defaultsDisabled ? [] : DEFAULT_DIFF_EXCLUDE_PATTERNS,
    diffExcludePathPatterns,
  }
})

/** Decides which model takes over when the review model fails. For an empty
 *  input, the review model decides:
 *  - The default model gets a fallback. Some providers skip its reasoning and
 *    the client rejects such an answer, so a review can use up the default
 *    model's attempts without a result.
 *  - Any other model gets none, because its user never agreed to send the code
 *    to a second model. */
const resolveFallbackModel = ({
  model,
  fallbackModelInput,
}: {
  model: string
  fallbackModelInput: string
}): string | null => {
  if (fallbackModelInput === "none") return null

  if (fallbackModelInput) return fallbackModelInput

  return matchesDefaultModel(model) ? DEFAULT_FALLBACK_MODEL : null
}

const inputsSchema = z.object({
  githubToken: z.string().min(1, "a value is required"),
  // Whitespace inside means a mis-pasted key. The message leaves the value out,
  // because it is a secret. An empty key passes the pattern and fails min(1)
  openrouterApiKey: z
    .string()
    .min(1, "a value is required")
    .regex(/^\S*$/, "must not contain spaces or line breaks"),
  model: z.string().transform((value) => value || DEFAULT_MODEL),
  fallbackModel: z.string(),
  requestTimeoutSeconds: timerSafeSeconds(900),
  reviewTimeoutSeconds: timerSafeSeconds(1500),
  maxFindings: optionalPositiveInteger,
  severityThreshold: oneOfOrDefault(FINDING_SEVERITIES, "low"),
  // "/" and "." name no file. They stay in, and the workspace reader refuses them
  conventionsFile: z.string().transform((value) => {
    return value ? normalizeWorkspacePath(value) : "AGENTS.md"
  }),
  conventionsBudgetTokens: positiveIntegerOrDefault(8_000),
  phases: oneOfOrDefault(PHASE_MODES, "combined"),
  contextBudgetTokens: positiveIntegerOrDefault(300_000),
  traceRelatedFiles: booleanOrDefault(true),
  // The scans are bounded because missing a related file on a pathological
  // repo costs less than an unbounded walk
  maxScanFiles: positiveIntegerOrDefault(5_000),
  maxScanBytes: positiveIntegerOrDefault(524_288),
  maxRelatedFiles: positiveIntegerOrDefault(15),
  maxRelatedDocs: positiveIntegerOrDefault(10),
  // Empty is not the default here. action.yml defaults this input to
  // README.md, and an explicit empty value disables priority docs.
  // normalizeWorkspacePath("") yields ".", so it is stripped with empty entries
  priorityDocs: z.string().transform((value) => {
    return value
      .split(",")
      .map(normalizeWorkspacePath)
      .filter((segment) => segment !== "" && segment !== ".")
  }),
  excludePaths: z.string().transform((value) => {
    return value
      .split(",")
      .map(normalizeWorkspacePath)
      .filter((segment) => segment !== "" && segment !== ".")
  }),
  diffExcludePaths: diffExcludePathsInput,
  respectLinguistGenerated: booleanOrDefault(true),
  costSummary: booleanOrDefault(true),
  prNumberOverride: optionalPositiveInteger,
})

const configSchema = inputsSchema.transform(({ fallbackModel: fallbackModelInput, ...inputs }) => {
  return {
    ...inputs,
    fallbackModel: resolveFallbackModel({ model: inputs.model, fallbackModelInput }),
  }
})

export type ActionConfig = z.infer<typeof configSchema>

/** The name a workflow gives each config key in its `with:` block. main.ts
 *  reads the inputs by these names and parseConfig reports errors under them. */
export const ACTION_INPUT_NAMES: Readonly<Record<keyof ActionConfig, string>> = {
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
}

/** The name a later workflow step reads each output by. */
export const ACTION_OUTPUT_NAMES = {
  findingsCount: "findings_count",
  reviewUrl: "review_url",
  modelUsed: "model_used",
  skippedReason: "skipped_reason",
} as const

/**
 * Raw action inputs: strings from @actions/core getInput, except booleans.
 * - A workflow's boolean arrives pre-parsed from getBooleanInput, or undefined
 *   when the input was empty. getBooleanInput enforces the YAML 1.2 core-schema
 *   list (true|True|TRUE and the false equivalents) and throws on anything else.
 * - A boolean that a comment on the PR sets is text.
 * - main.ts collects the inputs, so this module stays pure and testable with
 *   plain objects. validateInputs does the remaining validation and coercion.
 */
export type RawInputs = Omit<
  Record<keyof ActionConfig, string>,
  "traceRelatedFiles" | "costSummary" | "respectLinguistGenerated"
> & {
  traceRelatedFiles: boolean | string | undefined
  costSummary: boolean | string | undefined
  respectLinguistGenerated: boolean | string | undefined
}

export const isConfigKey = (key: PropertyKey | undefined): key is keyof ActionConfig => {
  return key !== undefined && Object.hasOwn(ACTION_INPUT_NAMES, key)
}

const describeInputIssue = ({ path, message }: z.core.$ZodIssue): string => {
  const configKey = path[0]

  // Every check belongs to one config key, but Zod's type allows an issue without a path
  return isConfigKey(configKey) ? `${ACTION_INPUT_NAMES[configKey]}: ${message}` : message
}

export type InputValidation =
  { status: "valid"; config: ActionConfig } | { status: "invalid"; problems: string[] }

/** Checks the inputs without throwing. Each problem starts with the name of its
 *  input. */
export const validateInputs = (rawInputs: RawInputs): InputValidation => {
  const result = configSchema.safeParse(rawInputs)

  if (!result.success) {
    return { status: "invalid", problems: result.error.issues.map(describeInputIssue) }
  }
  return { status: "valid", config: result.data }
}

export const parseConfig = (rawInputs: RawInputs): ActionConfig => {
  const validation = validateInputs(rawInputs)

  if (validation.status === "invalid") {
    throw new Error(`invalid action inputs — ${validation.problems.join("; ")}`)
  }
  return validation.config
}
