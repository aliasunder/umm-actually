import { readFileSync } from "node:fs"

export type ReaderProfile = { name: string; pageSize: number }
export type ReaderTheme = { background: string; text: string }

let cachedProfile: ReaderProfile | undefined

/** The reading profile stored at `path`. */
export const loadProfile = (path: string): ReaderProfile => {
  cachedProfile ??= JSON.parse(readFileSync(path, "utf8")) as ReaderProfile
  return cachedProfile
}

const themesByPath = new Map<string, ReaderTheme>()

/** The colour theme stored at `path`. */
export const loadTheme = (path: string): ReaderTheme => {
  const knownTheme = themesByPath.get(path)
  if (knownTheme) return knownTheme

  const theme = JSON.parse(readFileSync(path, "utf8")) as ReaderTheme
  themesByPath.set(path, theme)
  return theme
}
