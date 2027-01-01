import type { Logger } from "../../src/logger.js"
import type { AttributedFinding, Finding } from "../../src/review/finding.js"
import {
  FINDING_CATEGORIES,
  FINDING_CONFIDENCES,
  FINDING_SEVERITIES,
} from "../../src/review/finding.js"

// Every input here is deterministic, so each benchmark run measures the same
// work.

/** Logger that drops every entry, so log formatting stays out of the measurements. */
export const createSilentLogger = (): Logger => {
  const silentLogger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => silentLogger,
  }
  return silentLogger
}

/** Mostly source and test paths, plus the generated, lockfile and git-quoted
 *  (non-ASCII) paths that real diffs carry. */
const createChangedPath = (fileIndex: number): string => {
  const moduleName = `module${fileIndex % 17}`

  switch (fileIndex % 10) {
    case 0:
      return `src/${moduleName}/__tests__/feature${fileIndex}.test.ts`
    case 1:
      return `dist/${moduleName}/feature${fileIndex}.js`
    case 2:
      return `packages/app${fileIndex % 4}/package-lock.json`
    case 3:
      return `docs/caf\\303\\251-${fileIndex}.md`
    case 4:
      return `public/assets/bundle${fileIndex}.min.js`
    default:
      return `src/${moduleName}/feature${fileIndex}.ts`
  }
}

const quotePathWhenEscaped = (prefixedPath: string): string => {
  return prefixedPath.includes("\\") ? `"${prefixedPath}"` : prefixedPath
}

const CONTEXT_LINES_PER_SIDE = 3
const DELETED_LINES_PER_HUNK = 2
const ADDED_LINES_PER_HUNK = 4
const LINES_BETWEEN_HUNKS = 40

const renderHunk = ({ fileIndex, hunkIndex }: { fileIndex: number; hunkIndex: number }): string => {
  const oldStart = 1 + hunkIndex * LINES_BETWEEN_HUNKS
  const newStart = oldStart + hunkIndex * (ADDED_LINES_PER_HUNK - DELETED_LINES_PER_HUNK)
  const oldLineCount = CONTEXT_LINES_PER_SIDE * 2 + DELETED_LINES_PER_HUNK
  const newLineCount = CONTEXT_LINES_PER_SIDE * 2 + ADDED_LINES_PER_HUNK
  const contextLines = Array.from({ length: CONTEXT_LINES_PER_SIDE }, (_, lineIndex) => {
    return ` const value${hunkIndex}_${lineIndex} = computeValue(${fileIndex}, ${lineIndex})`
  })
  const deletedLines = Array.from({ length: DELETED_LINES_PER_HUNK }, (_, lineIndex) => {
    return `-  if (input.length > ${lineIndex}) return legacyHandler(input, ${hunkIndex})`
  })
  const addedLines = Array.from({ length: ADDED_LINES_PER_HUNK }, (_, lineIndex) => {
    return `+  if (input.trim().length > ${lineIndex}) return handler({ input, offset: ${hunkIndex} })`
  })

  return [
    `@@ -${oldStart},${oldLineCount} +${newStart},${newLineCount} @@ export const feature${fileIndex} = () => {`,
    ...contextLines,
    ...deletedLines,
    ...addedLines,
    ...contextLines,
  ].join("\n")
}

const renderFileDiff = ({
  fileIndex,
  hunksPerFile,
}: {
  fileIndex: number
  hunksPerFile: number
}): string => {
  const changedPath = createChangedPath(fileIndex)
  const oldPath = quotePathWhenEscaped(`a/${changedPath}`)
  const newPath = quotePathWhenEscaped(`b/${changedPath}`)
  const hunks = Array.from({ length: hunksPerFile }, (_, hunkIndex) => {
    return renderHunk({ fileIndex, hunkIndex })
  })

  return [
    `diff --git ${oldPath} ${newPath}`,
    `index 1a2b3c4..5d6e7f8 100644`,
    `--- ${oldPath}`,
    `+++ ${newPath}`,
    ...hunks,
  ].join("\n")
}

/** Unified diff text in the format GitHub's diff API returns. */
export const createUnifiedDiff = ({
  fileCount,
  hunksPerFile,
}: {
  fileCount: number
  hunksPerFile: number
}): string => {
  const fileDiffs = Array.from({ length: fileCount }, (_, fileIndex) => {
    return renderFileDiff({ fileIndex, hunksPerFile })
  })
  return `${fileDiffs.join("\n")}\n`
}

/** Root .gitattributes of a monorepo that marks build output as generated. */
export const GIT_ATTRIBUTES_CONTENT = [
  "# Generated code",
  "dist/** linguist-generated",
  "**/generated/** linguist-generated=true",
  "src/**/*.pb.ts linguist-generated",
  "vendor/** -linguist-generated",
  "*.snap linguist-generated",
  "docs/api/** linguist-generated=false",
  "* text=auto eol=lf",
].join("\n")

/** Source lines of a changed file, in the same shape the synthetic diff uses. */
export const createSourceText = ({
  fileIndex,
  lineCount,
}: {
  fileIndex: number
  lineCount: number
}): string => {
  return Array.from({ length: lineCount }, (_, lineIndex) => {
    return `  const value${lineIndex} = computeValue(${fileIndex}, ${lineIndex}) // <review me>`
  }).join("\n")
}

/** A conventions file about as long as this repository's AGENTS.md (~35 KB),
 *  generated so edits to the real file do not move the benchmarks. */
export const createConventionsText = ({ sectionCount }: { sectionCount: number }): string => {
  return Array.from({ length: sectionCount }, (_, sectionIndex) => {
    const rules = Array.from({ length: 8 }, (_, ruleIndex) => {
      return `- Rule ${sectionIndex}.${ruleIndex}: a function that reads \`process.env\` takes the record as a param, so tests inject it.`
    })
    return [`## Section ${sectionIndex}`, "", ...rules].join("\n")
  }).join("\n\n")
}

const FINDING_TITLE_WORDS = [
  "guard",
  "cache",
  "retry",
  "timeout",
  "token",
  "budget",
  "anchor",
  "path",
  "header",
  "parser",
  "deadline",
  "comment",
]

const createFindingTitle = (findingIndex: number): string => {
  const words = [0, 3, 7, 11].map((offset) => {
    return FINDING_TITLE_WORDS[(findingIndex + offset) % FINDING_TITLE_WORDS.length]
  })
  return `Unchecked ${words.join(" ")} leaves the input unvalidated on retry ${findingIndex % 5}`
}

const pickCyclically = <Value>(values: ReadonlyArray<Value>, index: number): Value => {
  const value = values[index % values.length]

  if (value === undefined) throw new Error("pickCyclically needs a non-empty list")
  return value
}

/** Findings as the model reports them for one phase. Lines repeat across
 *  phases, so merge and dedupe have overlaps to collapse. */
export const createPhaseFindings = ({
  phaseIndex,
  findingCount,
  filePaths,
}: {
  phaseIndex: number
  findingCount: number
  filePaths: ReadonlyArray<string>
}): AttributedFinding[] => {
  return Array.from({ length: findingCount }, (_, findingIndex): AttributedFinding => {
    const globalIndex = phaseIndex * findingCount + findingIndex
    const line = 2 + (findingIndex % 9) * 20 + phaseIndex
    const hasRange = findingIndex % 3 === 0
    const finding: Finding = {
      file: pickCyclically(filePaths, findingIndex),
      line,
      end_line: hasRange ? line + 4 : null,
      category: pickCyclically(FINDING_CATEGORIES, findingIndex + phaseIndex),
      severity: pickCyclically(FINDING_SEVERITIES, globalIndex),
      confidence: pickCyclically(FINDING_CONFIDENCES, globalIndex + 1),
      title: createFindingTitle(globalIndex),
      description: `The handler at line ${line} reads the input before the guard runs, so an empty value reaches the parser.`,
      suggestion: findingIndex % 4 === 0 ? null : "Move the guard above the first read.",
      failure_scenario: `A pull request with an empty title makes feature${findingIndex} throw during review.`,
    }
    return { ...finding, modelUsed: "z-ai/glm-5.3-flash" }
  })
}
