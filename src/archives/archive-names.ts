/** Turns an archive's title into a lower-case file name. */
export const toArchiveFileName = (title: string): string => {
  return `${title.trim().toLowerCase().replaceAll("/", "-")}.json`
}
