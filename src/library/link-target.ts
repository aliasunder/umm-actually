export type LinkTarget = { page: string; heading: string }

/** Splits "guide#setup" into its page and heading. A target such as "#setup"
 *  points to a heading on the page that holds the link. */
export const splitLinkTarget = (target: string): LinkTarget => {
  const hashPosition = target.indexOf("#")
  if (hashPosition > 0) {
    return { page: target.slice(0, hashPosition), heading: target.slice(hashPosition + 1) }
  }
  return { page: target, heading: "" }
}

/** The extension without its dot, or "" when the name has none. */
export const getExtension = (fileName: string): string => {
  const dotPosition = fileName.lastIndexOf(".")
  // A name that starts with its only dot, such as ".gitignore", is a hidden
  // file with no extension, so position 0 is left out on purpose
  return dotPosition > 0 ? fileName.slice(dotPosition + 1) : ""
}

/** The folder that holds a path, by its first part. */
export const topFolder = (path: string): string => {
  const slashPosition = path.indexOf("/")
  if (slashPosition > 0) return path.slice(0, slashPosition)
  return "Unsorted"
}
