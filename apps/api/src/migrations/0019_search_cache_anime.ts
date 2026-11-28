import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// Searches covering anime ran while AniList blocked the server and were cached as done. Search them again.
export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`DELETE FROM search_enrichment WHERE query LIKE 'anime:%' OR query LIKE 'all:%'`
})
