export type Folder = { path: string; files: string[] }

/** The files of a folder below `root`. A folder outside `root` lists nothing. */
export const listFiles = (folders: readonly Folder[], root: string, path: string): string[] => {
  if (path !== root && !path.startsWith(`${root}/`)) return []
  return folders.find((folder) => folder.path === path)?.files ?? []
}

/** The name shown for a folder: its last part, or "Library" for the root. */
export const folderLabel = (root: string, path: string): string => {
  if (path === root) return "Library"
  return path.split("/").at(-1) ?? path
}

/** Moves a file to the end or to the start of a folder's list. */
export const pinFile = (files: readonly string[], name: string, place: "start" | "end"): string[] => {
  const others = files.filter((file) => file !== name)
  if (place === "start") return [name, ...others]
  return [...others, name]
}

/** Joins two lists, first list first, without repeats. */
export const mergeFiles = (first: readonly string[], second: readonly string[]): string[] => {
  if (second.length === 0) return [...first]
  return [...new Set([...first, ...second])]
}
