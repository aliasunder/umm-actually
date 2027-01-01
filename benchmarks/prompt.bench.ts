import parseDiff from "parse-diff"
import { describe, test } from "vitest"
import { annotateDiff } from "../src/diff/annotate-diff.js"
import { computeCommentableLines, newFilePath } from "../src/diff/commentable-lines.js"
import { mapFindingsToReview } from "../src/review/comment-mapping.js"
import {
  buildPassMessage,
  buildSystemPrompt,
  buildUserPrompt,
  type PriorBotComment,
  type PromptFile,
} from "../src/review/prompt.js"
import { resolveStages } from "../src/review/phases.js"
import {
  createConventionsText,
  createPhaseFindings,
  createSourceText,
  createUnifiedDiff,
} from "./helpers/synthetic-pull-request.js"

const diffFiles = parseDiff(createUnifiedDiff({ fileCount: 40, hunksPerFile: 6 }))
const annotatedDiff = annotateDiff(diffFiles)
const changedPaths = diffFiles.map(newFilePath).filter((changedPath) => changedPath !== null)

const conventions = createConventionsText({ sectionCount: 40 })

const changedFiles: PromptFile[] = changedPaths.map((changedPath, fileIndex) => ({
  path: changedPath,
  content: createSourceText({ fileIndex, lineCount: 300 }),
  includedAs: "full",
}))
const relatedFiles: PromptFile[] = Array.from({ length: 10 }, (_, fileIndex) => ({
  path: `src/callers/caller${fileIndex}.ts`,
  content: createSourceText({ fileIndex, lineCount: 200 }),
  includedAs: "full",
  reason: `imports ${changedPaths[fileIndex] ?? "a changed file"}`,
}))

const previousFindings = createPhaseFindings({
  phaseIndex: 0,
  findingCount: 20,
  filePaths: changedPaths,
})
const { comments: previousComments } = mapFindingsToReview({
  findings: previousFindings,
  commentableByPath: computeCommentableLines(diffFiles),
})
const priorBotComments: PriorBotComment[] = previousComments.map((comment) => ({
  body: comment.body,
  thread: {
    path: comment.path,
    line: comment.line,
    isResolved: false,
    maintainerReplies: ["Deferring this one: the <input> is validated upstream."],
  },
}))

const prContext = {
  prNumber: 256,
  title: "feat: trace changed code into its callers",
  body: "Adds caller tracing and updates the <diff> rendering.",
  headSha: "5d6e7f8",
  headRef: "feat/trace-callers",
  baseRef: "main",
}

const sequentialPhases = resolveStages("sequential").flat()

describe("prompt assembly", () => {
  test("build system prompt", async ({ bench }) => {
    await bench("build system prompt", () => {
      buildSystemPrompt()
    }).run()
  })

  test("build user prompt", async ({ bench }) => {
    await bench("build user prompt", () => {
      buildUserPrompt({
        prContext,
        conventions,
        conventionsFile: "AGENTS.md",
        conventionsBudgetTokens: 12_000,
        changedFiles,
        relatedFiles,
        relatedDocs: [],
        annotatedDiff,
        priorBotComments,
        delimiterNonce: "0a1b2c3d4e5f",
      })
    }).run()
  })

  test("build pass messages", async ({ bench }) => {
    await bench("build pass messages", () => {
      for (const { pass } of sequentialPhases) {
        if (pass === null) continue

        buildPassMessage({
          prContext,
          priorFindings: previousFindings,
          pass,
          delimiterNonce: "0a1b2c3d4e5f",
        })
      }
    }).run()
  })
})
