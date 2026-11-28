import { PgClient } from "@effect/sql-pg"
import { Effect, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { groupSeries } from "../src/ingest/series.ts"
import { API } from "./client.ts"

// Needs the local database with an ingested catalog: API_URL=http://localhost:3000 pnpm test
const run = API ? describe : describe.skip

process.loadEnvFile(fileURLToPath(new URL("../../../.env", import.meta.url)))
const db = PgClient.layer({ url: Redacted.make(process.env.DATABASE_URL!), maxConnections: 1 })

class Rollback {
  constructor(readonly value: unknown) {}
}

const inRollback = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
  Effect.runPromise(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    return yield* sql.withTransaction(Effect.flatMap(body, (a) => Effect.fail(new Rollback(a))))
  }).pipe(
    Effect.catchIf((e): e is Rollback => e instanceof Rollback, (e) => Effect.succeed(e.value as A)),
    Effect.provide(db)
  )) as Promise<A>

run("groupSeries", () => {
  it("puts films and specials without relations into the show their title names", async () => {
    const rows = await inRollback(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const ids: Array<number> = []
      const item = (title: string, original: string | null, format: string | null) =>
        sql<{ id: number }>`
          INSERT INTO item (category, title, original_title, year, language, meta)
          VALUES ('anime', ${title}, ${original}, 2015, 'ja', ${JSON.stringify(format ? { format } : {})}::jsonb)
          RETURNING id::int AS id`.pipe(Effect.map((r) => r[0]!.id))
      ids.push(yield* item("Zz Quiet Giants", "Zz Shizuka na Kyojin", "TV"))
      ids.push(yield* item("Zzore Saga", null, "TV"))
      // A film refiled from TMDB, with no format or relations.
      ids.push(yield* item("Zz Quiet Giants: The Wings", "Gekijouban Zz Shizuka na Kyojin Kouhen", null))
      ids.push(yield* item("Gekijouban Zz Shizuka na Kyojin", null, "MOVIE"))
      ids.push(yield* item("10-pun de Oitsukeru: Zz Quiet Giants", null, "ONA"))
      // Its only relation fails the title check, so it's alone after relations too.
      const dome = yield* item("Zz Quiet Giants in the Dome", null, "MOVIE")
      const crossover = yield* item("Zz Unrelated Crossover", null, "TV")
      ids.push(dome, crossover)
      yield* sql`INSERT INTO item_relation (from_item, to_item, kind) VALUES (${dome}, ${crossover}, 'related')`
      // Two words inside a longer title are too loose to go on.
      ids.push(yield* item("Agonashi Zzore Saga", null, "TV_SHORT"))
      yield* groupSeries()
      return yield* sql<{ row: string }>`
        SELECT i.title || ' -> ' || COALESCE(h.title, '-') AS row FROM item i LEFT JOIN item h ON h.id = i.series
        WHERE i.id = ANY (${ids}::bigint[])`.pipe(Effect.map((r) => r.map((x) => x.row).sort()))
    }))
    expect(rows).toEqual([
      "10-pun de Oitsukeru: Zz Quiet Giants -> Zz Quiet Giants",
      "Agonashi Zzore Saga -> -",
      "Gekijouban Zz Shizuka na Kyojin -> Zz Quiet Giants",
      "Zz Quiet Giants -> Zz Quiet Giants",
      "Zz Quiet Giants in the Dome -> Zz Quiet Giants",
      "Zz Quiet Giants: The Wings -> Zz Quiet Giants",
      "Zz Unrelated Crossover -> -",
      "Zzore Saga -> -"
    ])
  }, 120_000)
})
