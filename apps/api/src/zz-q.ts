import { PgClient } from "@effect/sql-pg"
import { Effect, Redacted } from "effect"
import { SqlClient } from "effect/sql"
const q = process.argv[2]!
Effect.runPromise(Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql.unsafe(q)
  for (const r of rows) console.log(JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? Number(v) : v)))
}).pipe(Effect.provide(PgClient.layer({ url: Redacted.make(process.env.PROD_DATABASE_URL!) })))).catch((e) => console.log("ERR", String(e)))
