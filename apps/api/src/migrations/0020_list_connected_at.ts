import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// A title removed from Magpie is deleted from a list only if the list was connected when it was removed.
export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`ALTER TABLE list_connection ADD COLUMN IF NOT EXISTS connected_at timestamptz NOT NULL DEFAULT now()`
})
