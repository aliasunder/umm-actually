const BYTES_PER_KILOBYTE = 1000

/** A short label such as "2 kB" for a file size, rounded up. */
export const formatSizeLabel = (bytes: number): string => {
  let kilobytes = 0
  for (let rest = bytes; rest > 0; rest -= BYTES_PER_KILOBYTE) kilobytes += 1
  return `${kilobytes} kB`
}

/** "3 of 10 files", or "no files" when there are none. */
export const formatProgressLabel = (done: number, total: number): string => {
  if (total == 0) return "no files"
  return `${done} of ${total} files`
}
