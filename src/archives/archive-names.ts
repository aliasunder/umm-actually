/** Turns an archive's title into a file name. */
export const toArchiveFileName = (title: string): string => {
  return `${title.trim().replaceAll("/", "-")}.json`
}
