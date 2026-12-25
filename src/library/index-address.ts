import envVar from "env-var"

const env = envVar.from(process.env)

/** The address of the search index, for the job that rebuilds it at night.
 *  The job runs beside the web app and reads the same settings. */
export const getIndexAddress = (): string => {
  const address = env.get("SEARCH_INDEX_URL").asString()
  if (!address) throw new Error("the address of the search index is empty")
  return address
}
