import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`
    CREATE TABLE list_connection (
      user_id uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
      service text NOT NULL CHECK (service IN ('mal', 'anilist')),
      username text,
      access_token text NOT NULL,
      refresh_token text,
      expires_at timestamptz,
      -- List entries that matched no catalog title even after an AniList lookup, so later syncs don't look them up again.
      skipped text[] NOT NULL DEFAULT '{}',
      synced_at timestamptz,
      checked_at timestamptz,
      PRIMARY KEY (user_id, service)
    )`
  yield* sql`
    CREATE TABLE list_oauth (
      user_id uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
      service text NOT NULL,
      state text NOT NULL,
      verifier text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, service)
    )`
})
