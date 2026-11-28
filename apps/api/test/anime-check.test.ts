import { PgClient } from "@effect/sql-pg"
import { Effect, Layer, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { checkAnimation } from "../src/animeCheck.ts"
import { Tmdb } from "../src/Tmdb.ts"
import { API } from "./client.ts"

// Needs the local database, migrated: API_URL=http://localhost:3000 pnpm test
const run = API ? describe : describe.skip

process.loadEnvFile(fileURLToPath(new URL("../../../.env", import.meta.url)))

// TMDB ids this test makes up. TMDB files 9900001 and 9900003 as live action.
const LIVE_ACTION = new Set(["9900001", "9900003"])
const asked: Array<string> = []
const fakeTmdb = Tmdb.of({
  regions: Effect.succeed([]),
  providers: () => Effect.succeed([]),
  offers: () => Effect.succeed({}),
  discover: () => Effect.succeed({ totalPages: 0, ids: [] }),
  seasons: () => Effect.succeed([]),
  isAnimation: (media, id) => Effect.sync(() => (asked.push(`${media}/${id}`), !LIVE_ACTION.has(id)))
})
const layer = Layer.mergeAll(
  Layer.succeed(Tmdb, fakeTmdb),
  PgClient.layer({ url: Redacted.make(process.env.DATABASE_URL!), maxConnections: 1 })
)

class Rollback {
  constructor(readonly value: unknown) {}
}

const inRollback = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient | Tmdb>) =>
  Effect.runPromise(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    return yield* sql.withTransaction(Effect.flatMap(body, (a) => Effect.fail(new Rollback(a))))
  }).pipe(
    Effect.catchIf((e): e is Rollback => e instanceof Rollback, (e) => Effect.succeed(e.value as A)),
    Effect.provide(layer)
  )) as Promise<A>

run("checkAnimation", () => {
  it("files only what TMDB calls animation as anime, and moves live action back", async () => {
    const result = await inRollback(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      // Ahead of every real title, so the check reaches these first.
      yield* sql`UPDATE item SET meta = meta || '{"tmdb_animation": true}'::jsonb
                 WHERE language = 'ja' AND 'animation' = ANY (genres) AND NOT meta ? 'tmdb_animation'`
      const item = (category: string, title: string, source: string, id: string) =>
        Effect.gen(function*() {
          const [row] = yield* sql<{ id: number }>`
            INSERT INTO item (category, title, year, language, genres, popularity)
            VALUES (${category}::category, ${title}, 1971, 'ja', ${["animation", "drama"]}::text[], 1)
            RETURNING id::int AS id`
          yield* sql`INSERT INTO item_external_id (source, external_id, item_id) VALUES (${source}, ${id}, ${row!.id})`
          return row!.id
        })
      yield* item("movie", "Zz Live Action Film", "tmdb_movie", "9900001")
      yield* item("movie", "Zz Animated Film", "tmdb_movie", "9900002")
      yield* item("anime", "Zz Refiled Live Action", "tmdb_movie", "9900003")
      const listed = yield* item("anime", "Zz Listed Anime", "tmdb_movie", "9900004")
      yield* sql`INSERT INTO item_external_id (source, external_id, item_id) VALUES ('anilist', '9900004', ${listed})`

      const check = yield* checkAnimation(10)
      yield* sql`SELECT * FROM merge_anime_twins()`
      const rows = yield* sql<{ title: string; category: string; flag: string | null }>`
        SELECT title, category::text AS category, meta->>'tmdb_animation' AS flag FROM item WHERE title LIKE 'Zz %' ORDER BY title`
      return { check, rows: rows.map((r) => `${r.title}: ${r.category}, ${r.flag}`) }
    }))
    expect(result).toEqual({
      check: { checked: 3, moved: 1 },
      rows: [
        "Zz Animated Film: anime, true",
        "Zz Listed Anime: anime, null",
        "Zz Live Action Film: movie, false",
        "Zz Refiled Live Action: movie, false"
      ]
    })
    expect(asked.sort()).toEqual(["movie/9900001", "movie/9900002", "movie/9900003"])
  })
})
