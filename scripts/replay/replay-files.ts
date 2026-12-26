import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { describeError } from "../../src/logger.js"
import type { ReplayRun } from "./compare-results.js"
import {
  FINDING_CATEGORIES,
  FINDING_CONFIDENCES,
  FINDING_SEVERITIES,
} from "../../src/review/finding.js"

const optionalText = z.string().optional()
const optionalSwitch = z.boolean().optional()

/** Action inputs by their ActionConfig names, as the strings a workflow passes.
 *  The two credentials and `prNumberOverride` are left out: a replay takes its
 *  key from the environment and its pull request from the case. */
const reviewInputsSchema = z.strictObject({
  model: optionalText,
  fallbackModel: optionalText,
  requestTimeoutSeconds: optionalText,
  reviewTimeoutSeconds: optionalText,
  maxFindings: optionalText,
  severityThreshold: optionalText,
  conventionsFile: optionalText,
  conventionsBudgetTokens: optionalText,
  phases: optionalText,
  contextBudgetTokens: optionalText,
  traceRelatedFiles: optionalSwitch,
  maxScanFiles: optionalText,
  maxScanBytes: optionalText,
  maxRelatedFiles: optionalText,
  maxRelatedDocs: optionalText,
  priorityDocs: optionalText,
  excludePaths: optionalText,
  diffExcludePaths: optionalText,
  respectLinguistGenerated: optionalSwitch,
  costSummary: optionalSwitch,
})

export type ReviewInputs = z.infer<typeof reviewInputsSchema>

/** Names become folder names, so they hold no path separator or space. */
const folderSafeName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)

const commitSha = z.string().regex(/^[0-9a-f]{40}$/)

const reviewCaseSchema = z.strictObject({
  id: folderSafeName,
  repositoryUrl: z.string().min(1),
  prNumber: z.int().positive(),
  /** Title and description as they read when the original review ran. */
  title: z.string(),
  body: z.string().nullable(),
  headRef: z.string(),
  baseRef: z.string(),
  headSha: commitSha,
  /** The merge base of the pull request, so `git diff base head` is its diff. */
  baseSha: commitSha,
})

export type ReviewCase = z.infer<typeof reviewCaseSchema>

const caseFileSchema = z.strictObject({
  /** Inputs every configuration starts from. */
  inputs: reviewInputsSchema,
  cases: z
    .array(reviewCaseSchema)
    .min(1)
    .refine((cases) => new Set(cases.map(({ id }) => id)).size === cases.length, {
      error: "two cases share an id",
    }),
})

export type CaseFile = z.infer<typeof caseFileSchema>

const CLAIM_LABELS = ["valid", "rebutted", "other"] as const
export type ClaimLabel = (typeof CLAIM_LABELS)[number]

const claimSchema = z.strictObject({
  caseId: folderSafeName,
  /** `other` is a claim whose answer settles neither way, such as a deferral. */
  label: z.enum(CLAIM_LABELS),
  title: z.string().min(1),
  description: z.string(),
  /** Configurations whose replay contributed the claim; empty for a claim from
   *  the original review. */
  foundIn: z.array(folderSafeName),
  /** Texts of findings a person judged to repeat this claim. The matcher
   *  compares with them too, so one correction by hand holds from then on. */
  otherWordings: z
    .array(z.strictObject({ title: z.string(), description: z.string() }))
    .default([]),
  /** Where the claim points, for the person who reads or judges it. */
  locations: z.array(z.strictObject({ file: z.string(), line: z.int().positive() })).min(1),
})

export type Claim = z.infer<typeof claimSchema>

const claimFileSchema = z.strictObject({ claims: z.array(claimSchema) })

const configurationSchema = z.strictObject({
  name: folderSafeName,
  // An unset model or phases input selects the action's default, which can
  // differ from what the replay is meant to test, so a configuration states both
  inputs: reviewInputsSchema.extend({
    model: z.string().min(1),
    phases: z.string().min(1),
  }),
})

export type Configuration = z.infer<typeof configurationSchema>

const configurationFileSchema = z.array(configurationSchema).min(1)

const replayedFindingSchema = z.strictObject({
  phase: z.string(),
  modelUsed: z.string(),
  file: z.string(),
  line: z.int().positive(),
  category: z.enum(FINDING_CATEGORIES),
  severity: z.enum(FINDING_SEVERITIES),
  confidence: z.enum(FINDING_CONFIDENCES),
  title: z.string(),
  description: z.string(),
  failureScenario: z.string(),
  /** False for a finding posted as its own comment, outside the diff. */
  inline: z.boolean(),
})

export type ReplayedFinding = z.infer<typeof replayedFindingSchema>

/** Loose, so a field the client adds to its attempts is saved and read back. */
const replayedAttemptSchema = z.looseObject({
  phase: z.string(),
  model: z.string(),
  outcome: z.string(),
  costUsd: z.number().nullable(),
})

export type ReplayedAttempt = z.infer<typeof replayedAttemptSchema>

const replayOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("reviewed") }),
  z.strictObject({ status: z.literal("incomplete"), failedPhases: z.array(z.string()) }),
  z.strictObject({ status: z.literal("skipped"), reason: z.string() }),
  z.strictObject({ status: z.literal("failed"), error: z.string() }),
])

const caseResultSchema = z.strictObject({
  configuration: folderSafeName,
  inputs: reviewInputsSchema,
  engineCommit: z.string(),
  /** Git's hash of the src folder, equal for commits that change only other files. */
  engineTree: z.string(),
  caseId: folderSafeName,
  /** Hash of the case the engine read. Results compare only when it is equal. */
  caseHash: z.string(),
  outcome: replayOutcomeSchema,
  findings: z.array(replayedFindingSchema),
  /** Posted comments that matched no structured finding of any phase. */
  unidentifiedCommentCount: z.int().nonnegative(),
  attempts: z.array(replayedAttemptSchema),
  durationMs: z.number().nonnegative(),
})

export type CaseResult = z.infer<typeof caseResultSchema>

const readJsonFile = <Schema extends z.ZodType>(path: string, schema: Schema): z.infer<Schema> => {
  const fileText = readFileSync(path, "utf8")
  const parseJson = (): unknown => {
    try {
      return JSON.parse(fileText)
    } catch (error) {
      throw new Error(`${path} is not valid JSON: ${describeError(error)}`, { cause: error })
    }
  }
  const parsed = schema.safeParse(parseJson())

  if (!parsed.success) {
    throw new Error(`${path} is not in the expected format:\n${z.prettifyError(parsed.error)}`)
  }
  return parsed.data
}

export const readCaseFile = (path: string): CaseFile => readJsonFile(path, caseFileSchema)

/** The case file with only the cases a comma-separated list names. A blank list
 *  keeps them all, because the Replay workflow passes one by default. */
export const selectCases = (caseFile: CaseFile, caseIdList: string): CaseFile => {
  if (!caseIdList.trim()) return caseFile

  const caseIds = caseIdList.split(",").map((caseId) => caseId.trim())
  const knownIds = caseFile.cases.map(({ id }) => id)
  const unknownIds = caseIds.filter((caseId) => !knownIds.includes(caseId))

  if (unknownIds.length > 0) {
    const quotedIds = unknownIds.map((caseId) => `"${caseId}"`).join(", ")
    throw new Error(`no case named ${quotedIds}; the case file holds ${knownIds.join(", ")}`)
  }
  return { ...caseFile, cases: caseFile.cases.filter(({ id }) => caseIds.includes(id)) }
}

export const readClaims = (path: string): Claim[] => readJsonFile(path, claimFileSchema).claims

export const readConfigurations = (path: string): Configuration[] => {
  return readJsonFile(path, configurationFileSchema)
}

export const readCaseResult = (path: string): CaseResult => readJsonFile(path, caseResultSchema)

/** The results one run saved in its folder. Refuses a folder holding several
 *  runs, which would read back as one. */
export const readSavedRun = (folder: string): ReplayRun => {
  const results = readdirSync(folder)
    .filter((fileName) => fileName.endsWith(".json"))
    .toSorted()
    .map((fileName) => readCaseResult(join(folder, fileName)))
  const [configuration, ...otherConfigurations] = new Set(
    results.map((result) => result.configuration),
  )

  if (!configuration || otherConfigurations.length > 0) {
    throw new Error(`${folder} must hold the results of exactly one run`)
  }
  return { configuration, results }
}
