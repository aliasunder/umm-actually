import parseDiff from "parse-diff"
import { describe, test } from "vitest"
import { DEFAULT_DIFF_EXCLUDE_PATTERNS } from "../src/config.js"
import { annotateDiff } from "../src/diff/annotate-diff.js"
import { computeCommentableLines } from "../src/diff/commentable-lines.js"
import { createExclusionMatcher, partitionExcludedFiles } from "../src/diff/exclusion.js"
import { decodeQuotedFilePaths } from "../src/diff/quoted-paths.js"
import {
  createSilentLogger,
  createUnifiedDiff,
  GIT_ATTRIBUTES_CONTENT,
} from "./helpers/synthetic-pull-request.js"

// 300 changed files with 6 hunks each, the size of a large PR.
const unifiedDiff = createUnifiedDiff({ fileCount: 300, hunksPerFile: 6 })
const logger = createSilentLogger()
const { files: decodedFiles } = decodeQuotedFilePaths(parseDiff(unifiedDiff), logger)
const diffExcludeConfig = {
  defaultPatterns: DEFAULT_DIFF_EXCLUDE_PATTERNS,
  diffExcludePathPatterns: ["**/fixtures/**", "**/*.snap"],
  gitAttributesContent: GIT_ATTRIBUTES_CONTENT,
}
const exclusionMatcher = createExclusionMatcher(diffExcludeConfig, logger)
const { kept: reviewableFiles } = partitionExcludedFiles({
  files: decodedFiles,
  matcher: exclusionMatcher,
})

describe("review diff preparation", () => {
  test("parse and decode quoted paths", async ({ bench }) => {
    await bench("parse and decode quoted paths", () => {
      decodeQuotedFilePaths(parseDiff(unifiedDiff), logger)
    }).run()
  })

  test("partition excluded files", async ({ bench }) => {
    await bench("partition excluded files", () => {
      partitionExcludedFiles({
        files: decodedFiles,
        matcher: createExclusionMatcher(diffExcludeConfig, logger),
      })
    }).run()
  })

  test("annotate diff", async ({ bench }) => {
    await bench("annotate diff", () => {
      annotateDiff(reviewableFiles)
    }).run()
  })

  test("compute commentable lines", async ({ bench }) => {
    await bench("compute commentable lines", () => {
      computeCommentableLines(reviewableFiles)
    }).run()
  })
})
