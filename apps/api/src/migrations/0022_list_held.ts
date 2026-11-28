import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// The anime ids each list held at its last sync. Empty until the first sync after this, so nothing reads as removed yet.
export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`ALTER TABLE list_connection ADD COLUMN IF NOT EXISTS held integer[] NOT NULL DEFAULT '{}'`
})
