import { describe, test } from "vitest"
import { findMentionedChangedPaths } from "../src/context/doc-mentions.js"
import {
  extractImportSpecifiers,
  resolveImportSpecifier,
} from "../src/context/import-resolution.js"
import { createSourceText } from "./helpers/synthetic-pull-request.js"

// The workspace scan reads every source and doc file from disk. Simulation
// leaves out that file I/O, so these benchmarks measure the per-file text work
// the scan does once a file is read.

const SOURCE_FILE_COUNT = 400
const DOC_FILE_COUNT = 60
const MODULE_COUNT = 20

const getSourcePath = (fileIndex: number): string => {
  return `src/module${fileIndex % MODULE_COUNT}/feature${fileIndex}.ts`
}

/** Each source file imports its two predecessors and a package, so the trace
 *  resolves relative and package specifiers alike. */
const createImportingSource = (fileIndex: number): string => {
  const importLines = [fileIndex - 1, fileIndex - 2]
    .filter((importedIndex) => importedIndex >= 0)
    .map((importedIndex) => {
      return `import { feature${importedIndex} } from "../module${importedIndex % MODULE_COUNT}/feature${importedIndex}.js"`
    })
  return [
    'import { readFile } from "node:fs/promises"',
    ...importLines,
    createSourceText({ fileIndex, lineCount: 80 }),
  ].join("\n")
}

const createDocText = (docIndex: number): string => {
  return [
    `# Module ${docIndex}`,
    `The entry point is ${getSourcePath(docIndex * 3)}, and feature${docIndex * 5}.ts handles retries.`,
    ...Array.from({ length: 60 }, (_, lineIndex) => {
      return `Line ${lineIndex} describes how the review budget is split between the diff and its context.`
    }),
  ].join("\n")
}

const scannedSources = Array.from({ length: SOURCE_FILE_COUNT }, (_, fileIndex) => ({
  path: getSourcePath(fileIndex),
  content: createImportingSource(fileIndex),
}))
const docContents = Array.from({ length: DOC_FILE_COUNT }, (_, docIndex) => createDocText(docIndex))
const changedPaths = Array.from({ length: 20 }, (_, changeIndex) => getSourcePath(changeIndex * 17))
const changedPathSet = new Set(changedPaths)

describe("workspace context", () => {
  test("trace imports of changed files", async ({ bench }) => {
    await bench("trace imports of changed files", () => {
      for (const scannedSource of scannedSources) {
        extractImportSpecifiers(scannedSource.content)
          .flatMap((specifier) => {
            return resolveImportSpecifier({ importerPath: scannedSource.path, specifier })
          })
          .filter((candidatePath) => changedPathSet.has(candidatePath))
      }
    }).run()
  })

  test("find changed paths mentioned in docs", async ({ bench }) => {
    await bench("find changed paths mentioned in docs", () => {
      for (const docContent of docContents) {
        findMentionedChangedPaths(docContent, changedPaths)
      }
    }).run()
  })
})
