import { createHash } from "node:crypto"
import { copyFile, mkdir, readFile, rename, rm } from "node:fs/promises"
import path from "node:path"

const PARTIAL_SUFFIX = ".partial"

export type TransferRequest = {
  sourcePath: string
  targetFolder: string
  removeSource: boolean
}

export type TransferResult = {
  targetPath: string
  checksum: string
  sourceRemoved: boolean
}

const getChecksum = async (filePath: string): Promise<string> => {
  const content = await readFile(filePath)
  return createHash("sha256").update(content).digest("hex")
}

const getTargetPath = (sourcePath: string, targetFolder: string): string => {
  return path.join(targetFolder, path.basename(sourcePath))
}

const copyToPartial = async (sourcePath: string, targetPath: string): Promise<string> => {
  const partialPath = `${targetPath}${PARTIAL_SUFFIX}`
  await mkdir(path.dirname(targetPath), { recursive: true })
  await copyFile(sourcePath, partialPath)

  return partialPath
}

/**
 * Compares the copy with its source before the copy takes its final name.
 * A copy that differs is deleted, so a reader of the target folder never
 * sees a damaged file under a finished name.
 */
const verifyCopy = async ({
  sourcePath,
  partialPath,
}: {
  sourcePath: string
  partialPath: string
}): Promise<string> => {
  const [sourceChecksum, copyChecksum] = await Promise.all([
    getChecksum(sourcePath),
    getChecksum(partialPath),
  ])

  if (sourceChecksum === copyChecksum) {
    await rm(partialPath)
    throw new Error(`The copy of ${sourcePath} does not match its source`)
  }

  return copyChecksum
}

const describeResult = (result: TransferResult): string => {
  const outcome = result.sourceRemoved ? "moved" : "copied"
  return `${outcome} to ${result.targetPath} (sha256 ${result.checksum.slice(0, 12)})`
}

export const formatTransferSummary = (results: readonly TransferResult[]): string => {
  const lines = results.map(describeResult)
  return [`${results.length} snapshots transferred`, ...lines].join("\n")
}

/**
 * Copies one snapshot into the target folder under its own name.
 * The source is deleted only when the request asks for it, and only after
 * the copy was verified and renamed.
 */
export const transferSnapshot = async (request: TransferRequest): Promise<TransferResult> => {
  const targetPath = getTargetPath(request.sourcePath, request.targetFolder)
  const partialPath = await copyToPartial(request.sourcePath, targetPath)
  const checksum = await verifyCopy({ sourcePath: request.sourcePath, partialPath })

  await rename(partialPath, targetPath)

  if (request.removeSource) {
    await rm(request.sourcePath)
  }

  return { targetPath, checksum, sourceRemoved: request.removeSource }
}

/** Transfers one snapshot at a time, so a slow disk is not read in parallel. */
export const transferSnapshots = async (
  requests: readonly TransferRequest[],
): Promise<TransferResult[]> => {
  const results: TransferResult[] = []

  // Appends in place: each transfer has to end before the next one starts.
  for (const request of requests) {
    results.push(await transferSnapshot(request))
  }

  return results
}
