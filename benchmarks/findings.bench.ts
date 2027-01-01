import parseDiff from "parse-diff"
import { describe, test } from "vitest"
import { computeCommentableLines, newFilePath } from "../src/diff/commentable-lines.js"
import {
  type AnchorSource,
  extractAnchors,
  findDuplicateMatch,
  mapFindingsToReview,
} from "../src/review/comment-mapping.js"
import { filterNonFindings } from "../src/review/filter-non-findings.js"
import { mergePhaseFindings } from "../src/review/merge-phase-findings.js"
import { selectFindings } from "../src/review/select-findings.js"
import { createPhaseFindings, createUnifiedDiff } from "./helpers/synthetic-pull-request.js"

const diffFiles = parseDiff(createUnifiedDiff({ fileCount: 60, hunksPerFile: 6 }))
const commentableByPath = computeCommentableLines(diffFiles)
const changedPaths = diffFiles.map(newFilePath).filter((changedPath) => changedPath !== null)

// Three phases, as the `sequential` phase mode runs, each report a busy PR's
// worth of findings.
const findingsByPhase = [0, 1, 2].map((phaseIndex) => {
  return createPhaseFindings({ phaseIndex, findingCount: 60, filePaths: changedPaths })
})
const allFindings = findingsByPhase.flat()
const { findings: mergedFindings } = mergePhaseFindings(findingsByPhase)

// On a re-review, the PR already carries the comments of several earlier runs.
const previousRunFindings = [3, 4, 5].flatMap((phaseIndex) => {
  return createPhaseFindings({ phaseIndex, findingCount: 60, filePaths: changedPaths })
})
const { comments: previousRunComments } = mapFindingsToReview({
  findings: previousRunFindings,
  commentableByPath,
})
const existingComments: AnchorSource[] = previousRunComments.map((comment) => ({
  body: comment.body,
  line: comment.line,
  originalLine: comment.line,
}))
const existingAnchors = extractAnchors(existingComments)

describe("findings post-processing", () => {
  test("filter non-findings", async ({ bench }) => {
    await bench("filter non-findings", () => {
      filterNonFindings(allFindings)
    }).run()
  })

  test("merge phase findings", async ({ bench }) => {
    await bench("merge phase findings", () => {
      mergePhaseFindings(findingsByPhase)
    }).run()
  })

  test("select findings", async ({ bench }) => {
    await bench("select findings", () => {
      selectFindings({ findings: allFindings, severityThreshold: "low", maxFindings: undefined })
    }).run()
  })

  test("map findings to review comments", async ({ bench }) => {
    await bench("map findings to review comments", () => {
      mapFindingsToReview({ findings: allFindings, commentableByPath })
    }).run()
  })

  test("extract anchors from existing comments", async ({ bench }) => {
    await bench("extract anchors from existing comments", () => {
      extractAnchors(existingComments)
    }).run()
  })

  test("match findings against existing anchors", async ({ bench }) => {
    await bench("match findings against existing anchors", () => {
      for (const finding of mergedFindings) {
        findDuplicateMatch(finding, existingAnchors)
      }
    }).run()
  })
})
