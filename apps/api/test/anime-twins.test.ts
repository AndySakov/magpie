import { PgClient } from "@effect/sql-pg"
import { Effect, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { API } from "./client.ts"

// Needs the local database, migrated: API_URL=http://localhost:3000 pnpm test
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

run("merge_anime_twins", () => {
  it("folds Japanese animation filed as film or TV into its anime entry, and files the rest as anime", async () => {
    const result = await inRollback(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const item = (category: string, title: string, year: number, language: string, genres: ReadonlyArray<string>, format?: string) =>
        sql<{ id: number }>`
          INSERT INTO item (category, title, year, language, genres, meta)
          VALUES (${category}::category, ${title}, ${year}, ${language}, ${genres}::text[], ${JSON.stringify(format ? { format } : {})}::jsonb)
          RETURNING id::int AS id`.pipe(Effect.map((r) => r[0]!.id))
      const show = yield* item("anime", "Zz Twin Show", 2010, "ja", ["drama"], "TV")
      const film = yield* item("anime", "Zz Twin Film", 2012, "ja", ["drama"], "MOVIE")
      const showDup = yield* item("tv", "Zz Twin Show", 2010, "ja", ["animation", "drama"])
      const filmDup = yield* item("movie", "zz twin film", 2013, "ja", ["animation"])
      const sameNameFilm = yield* item("movie", "Zz Twin Show", 2010, "ja", ["animation"])
      const liveAction = yield* item("movie", "Zz Twin Film", 2012, "en", ["animation"])
      const curly = yield* item("anime", "Zz Hell’s Twin: The Show", 2023, "ja", ["action"], "TV")
      const straight = yield* item("tv", "Zz Hell's Twin - the show", 2023, "ja", ["animation"])

      yield* sql`INSERT INTO item_external_id (source, external_id, item_id) VALUES ('tmdb_tv', 'zz-1', ${showDup}), ('imdb', 'ttzz1', ${showDup})`
      const [u] = yield* sql<{ id: string }>`INSERT INTO app_user (name) VALUES ('anime-twins-test') RETURNING id::text`
      yield* sql`INSERT INTO user_item (user_id, item_id, status, updated_at) VALUES
                 (${u!.id}::uuid, ${show}, 'want', '2024-01-01'), (${u!.id}::uuid, ${showDup}, 'finished', '2024-02-01'),
                 (${u!.id}::uuid, ${filmDup}, 'in_progress', '2024-03-01')`
      yield* sql`INSERT INTO event (user_id, item_id, kind, status) VALUES (${u!.id}::uuid, ${showDup}, 'status', 'finished')`
      yield* sql`INSERT INTO ml_rating (ml_user, item_id, rating) VALUES (1, ${film}, 4), (1, ${filmDup}, 2), (2, ${filmDup}, 5)`

      const [counts] = yield* sql<{ merged: number; refiled: number }>`SELECT * FROM merge_anime_twins()`
      const ids = [show, film, showDup, filmDup, sameNameFilm, liveAction, curly, straight]
      const name = new Map([
        [show, "show"], [film, "film"], [showDup, "showDup"], [filmDup, "filmDup"], [sameNameFilm, "sameNameFilm"], [liveAction, "liveAction"],
        [curly, "curly"], [straight, "straight"]
      ])
      const items = yield* sql<{ id: number; category: string }>`SELECT id::int AS id, category::text FROM item WHERE id = ANY(${ids}::bigint[]) ORDER BY id`
      const external = yield* sql<{ source: string; item_id: number }>`
        SELECT source, item_id::int FROM item_external_id WHERE external_id IN ('zz-1', 'ttzz1') ORDER BY source`
      const library = yield* sql<{ item_id: number; status: string }>`
        SELECT item_id::int, status::text FROM user_item WHERE user_id = ${u!.id}::uuid ORDER BY item_id`
      const events = yield* sql<{ item_id: number }>`SELECT item_id::int FROM event WHERE user_id = ${u!.id}::uuid`
      const ml = yield* sql<{ ml_user: number; item_id: number; rating: number }>`
        SELECT ml_user, item_id::int, rating FROM ml_rating WHERE item_id = ANY(${ids}::bigint[]) ORDER BY ml_user`
      return {
        counts: { ...counts },
        items: items.map((i) => `${name.get(i.id)}:${i.category}`),
        external: external.map((e) => `${e.source}:${name.get(e.item_id)}`),
        library: library.map((l) => `${name.get(l.item_id)}:${l.status}`),
        events: events.map((e) => name.get(e.item_id)),
        ml: ml.map((m) => `${m.ml_user}:${name.get(m.item_id)}:${m.rating}`)
      }
    }))
    expect(result).toEqual({
      counts: { merged: 3, refiled: 1 },
      items: ["show:anime", "film:anime", "sameNameFilm:anime", "liveAction:movie", "curly:anime"],
      external: ["imdb:show", "tmdb_tv:show"],
      library: ["show:finished", "film:in_progress"],
      events: ["show"],
      ml: ["1:film:4", "2:film:5"]
    })
  })
})
