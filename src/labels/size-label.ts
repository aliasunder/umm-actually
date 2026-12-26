const BYTES_PER_KILOBYTE = 1000

/** A short label such as "2 kB" for a file size, rounded up. */
export const formatSizeLabel = (bytes: number): string => {
  return `${Math.max(1, Math.ceil(bytes / BYTES_PER_KILOBYTE))} kB`
}

/** "3 of 10 files", or "no files" when there are none. */
export const formatProgressLabel = (done: number, total: number): string => {
  return total === 0 ? "no files" : `${done} of ${total} files`
}
