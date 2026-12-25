import { Resource } from "./linked-resources.js"

/** The address of the search index, for the job that rebuilds it at night.
 *  The job runs beside the web app and reads the same settings. */
export const getIndexAddress = (): string => {
  // The linked resource that holds the value the web app reads as SEARCH_INDEX_URL
  const address = Resource.SearchIndexUrl.value
  if (!address) throw new Error("the address of the search index is empty")
  return address
}
