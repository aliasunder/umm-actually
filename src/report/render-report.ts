import type { Report } from "./types.js"

/** The report's cover page. The title is typed by whoever uploads the report. */
export const renderCover = (report: Report): string => {
  return `<header><h1>${report.title}</h1><p>${report.rows.length} rows</p></header>`
}
