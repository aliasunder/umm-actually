type IndexJob = { path: string; revision: number }

export type IndexResult = { status: "indexed"; text: string } | { status: "cancelled" }

class SupersededJobError extends Error {
  constructor(path: string) {
    super(`indexing ${path} could not be completed; retry later`)
  }
}

export const createIndexQueue = (
  extractText: (path: string) => Promise<string>,
): { index: (job: IndexJob) => Promise<IndexResult> } => {
  const latestRevisions = new Map<string, number>()

  const runJob = async (job: IndexJob): Promise<string> => {
    latestRevisions.set(job.path, job.revision)
    const text = await extractText(job.path)

    if (latestRevisions.get(job.path) !== job.revision) throw new SupersededJobError(job.path)
    return text
  }

  const index = async (job: IndexJob): Promise<IndexResult> => {
    try {
      return { status: "indexed", text: await runJob(job) }
    } catch (error) {
      if (error instanceof SupersededJobError) return { status: "cancelled" }
      throw error
    }
  }

  return { index }
}
