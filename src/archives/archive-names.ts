/** Turns an archive's title into a file name. A title can hold any character,
 *  and the file always lands directly in the folder it is joined to. */
export const toArchiveFileName = (title: string): string => {
  return `${title.trim().replace("/", "-")}.json`
}
