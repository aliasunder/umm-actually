/** Requests a minute sent to the search service.
 *  - The service counts requests by key in fixed one-minute windows and answers
 *    429 for the rest of the window once 60 have arrived.
 *  - Two workers share the key, so each takes half.
 *  - The spare 5 leave room for a retry, which counts as a request too. */
const REQUESTS_PER_MINUTE = 25

/** Milliseconds to wait before the next request. */
export const nextRequestDelay = (requestsThisMinute: number, elapsed: number): number => {
  // First check whether the number of requests this minute is below the limit
  // If it is below the limit, return zero
  // Otherwise take one minute and subtract the time that has elapsed
  // Then make sure that the result is not negative and return it
  if (requestsThisMinute < REQUESTS_PER_MINUTE) return 0
  return Math.max(0, 60_000 - elapsed)
}
