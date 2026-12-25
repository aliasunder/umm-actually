export type PartStatements = {
  deleteParts: (path: string) => void
  insertPart: (path: string, part: string) => void
}

export type PartStore = {
  replaceParts: (path: string, parts: ReadonlyArray<string>) => void
  fillMissingParts: (paths: ReadonlyArray<string>) => void
}

/** `statements` is null when file search is turned off. */
export const createPartStore = (
  statements: PartStatements | null,
  readParts: (path: string) => string[],
): PartStore => {
  const getReader = (path: string): "text" | "canvas" | null => {
    if (!statements) return null

    return path.endsWith(".canvas") ? "canvas" : "text"
  }

  const writeParts = (path: string): void => {
    const parts = readParts(path)

    if (!statements) throw new Error(`${path} has no search row`)

    for (const part of parts) statements.insertPart(path, part)
  }

  const replaceParts = (path: string, parts: ReadonlyArray<string>): void => {
    if (!statements) return

    statements.deleteParts(path)
    for (const part of parts) statements.insertPart(path, part)
  }

  const fillMissingParts = (paths: ReadonlyArray<string>): void => {
    for (const path of paths) {
      if (getReader(path) === "text") writeParts(path)
    }
  }

  return { replaceParts, fillMissingParts }
}
