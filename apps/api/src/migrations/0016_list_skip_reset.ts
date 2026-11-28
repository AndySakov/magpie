import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// Titles were marked as unknown after a server-side AniList lookup that AniList had blocked. Look them up again.
export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`UPDATE list_connection SET skipped = '{}'`
})
