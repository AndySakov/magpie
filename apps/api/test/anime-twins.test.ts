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
      // Only the id map links these: different titles, and TMDB keeps both seasons under one show id.
      const seasonOne = yield* item("anime", "Zz Grimgar of Fantasy and Ash", 2016, "ja", ["fantasy"], "TV")
      const seasonTwo = yield* item("anime", "Zz Grimgar Second Season", 2017, "ja", ["fantasy"], "TV")
      const renamed = yield* item("tv", "Zz Grimgar, Ashes and Illusions", 2016, "ja", ["animation"])
      // TMDB gave this film no language or genre; the map still ties its TMDB id to an anime film.
      const bare = yield* item("movie", "Zz Bare Film", 2020, "", [])
      const bareTwin = yield* item("anime", "Zz Bare Film: The Anime", 2020, "ja", ["drama"], "MOVIE")
      // Korean animation folds in by title when AniList lists it, and otherwise stays a film.
      const koreanAnime = yield* item("anime", "Zz Seoul Twin", 2016, "ko", ["horror"], "MOVIE")
      const koreanDup = yield* item("movie", "Zz Seoul Twin", 2016, "ko", ["animation"])
      const lonelyKorean = yield* item("movie", "Zz Lonely Korean", 2016, "ko", ["animation"])
      // TMDB files the OVA under the show's id as season 0: the show still folds into the first season.
      const titan = yield* item("anime", "Zz Titan", 2013, "ja", ["action"], "TV")
      const titanOva = yield* item("anime", "Zz Titan OVA", 2013, "ja", ["action"], "OVA")
      const titanDup = yield* item("tv", "Zz Attack on Giants", 2013, "ja", ["animation"])
      // Two films the map ties to one anime entry are different works: neither folds in, both become anime.
      const golden = yield* item("anime", "Zz Golden Arc", 2012, "ja", ["action"], "MOVIE")
      const arcOne = yield* item("movie", "Zz Golden Arc I", 2012, "ja", ["animation"])
      const arcTwo = yield* item("movie", "Zz Golden Arc II", 2012, "ja", ["animation"])
      // The map ties this film to a parent entry, but an anime film with the same title and year is its twin.
      const heavenParent = yield* item("anime", "Zz Heaven Parent", 2017, "ja", ["action"], "MOVIE")
      const heavenOne = yield* item("anime", "Zz Heaven One", 2017, "ja", ["action"], "MOVIE")
      const heavenDup = yield* item("movie", "Zz Heaven One", 2017, "ja", ["animation"])
      // The map ties a 2013 film to the series' 2012 film: an id match for a film needs the same year.
      const beginnings = yield* item("anime", "Zz Beginnings", 2012, "ja", ["drama"], "MOVIE")
      const rebellion = yield* item("movie", "Zz Rebellion", 2013, "ja", ["animation"])
      yield* sql`INSERT INTO item_external_id (source, external_id, item_id) VALUES
                 ('anidb', 'zz-914', ${heavenParent}), ('tmdb_movie', 'zz-82', ${heavenDup}), ('kitsu', 'zz-915', ${beginnings}),
                 ('tmdb_movie', 'zz-83', ${rebellion})`
      yield* sql`INSERT INTO anime_id_map (key_source, key_id, tmdb_season, anime_source, anime_id) VALUES
                 ('tmdb_movie', 'zz-82', NULL, 'anidb', 'zz-914'), ('tmdb_movie', 'zz-83', NULL, 'kitsu', 'zz-915')`
      yield* sql`INSERT INTO item_external_id (source, external_id, item_id) VALUES
                 ('mal', 'zz-911', ${titan}), ('mal', 'zz-912', ${titanOva}), ('tmdb_tv', 'zz-79', ${titanDup}),
                 ('anilist', 'zz-913', ${golden}), ('tmdb_movie', 'zz-80', ${arcOne}), ('tmdb_movie', 'zz-81', ${arcTwo})`
      yield* sql`INSERT INTO anime_id_map (key_source, key_id, tmdb_season, anime_source, anime_id) VALUES
                 ('tmdb_tv', 'zz-79', 0, 'mal', 'zz-912'), ('tmdb_tv', 'zz-79', 1, 'mal', 'zz-911'),
                 ('tmdb_movie', 'zz-80', NULL, 'anilist', 'zz-913'), ('tmdb_movie', 'zz-81', NULL, 'anilist', 'zz-913')`
      yield* sql`INSERT INTO item_external_id (source, external_id, item_id) VALUES
                 ('mal', 'zz-901', ${seasonOne}), ('mal', 'zz-902', ${seasonTwo}), ('tmdb_tv', 'zz-77', ${renamed}),
                 ('tmdb_movie', 'zz-78', ${bare}), ('anilist', 'zz-903', ${bareTwin})`
      yield* sql`INSERT INTO anime_id_map (key_source, key_id, tmdb_season, anime_source, anime_id) VALUES
                 ('tmdb_tv', 'zz-77', 2, 'mal', 'zz-902'), ('tmdb_tv', 'zz-77', 1, 'mal', 'zz-901'), ('tmdb_movie', 'zz-78', NULL, 'anilist', 'zz-903')`

      yield* sql`INSERT INTO item_external_id (source, external_id, item_id) VALUES ('tmdb_tv', 'zz-1', ${showDup}), ('imdb', 'ttzz1', ${showDup})`
      const [u] = yield* sql<{ id: string }>`INSERT INTO app_user (name) VALUES ('anime-twins-test') RETURNING id::text`
      yield* sql`INSERT INTO user_item (user_id, item_id, status, updated_at) VALUES
                 (${u!.id}::uuid, ${show}, 'want', '2024-01-01'), (${u!.id}::uuid, ${showDup}, 'finished', '2024-02-01'),
                 (${u!.id}::uuid, ${filmDup}, 'in_progress', '2024-03-01')`
      yield* sql`INSERT INTO event (user_id, item_id, kind, status) VALUES (${u!.id}::uuid, ${showDup}, 'status', 'finished')`
      yield* sql`INSERT INTO ml_rating (ml_user, item_id, rating) VALUES (1, ${film}, 4), (1, ${filmDup}, 2), (2, ${filmDup}, 5)`

      // TMDB has confirmed these are animation (checkAnimation).
      yield* sql`UPDATE item SET meta = meta || '{"tmdb_animation": true}'::jsonb WHERE title LIKE 'Zz %' AND 'animation' = ANY (genres)`
      const [counts] = yield* sql<{ merged: number; refiled: number; removed: number }>`SELECT * FROM merge_anime_twins()`
      const ids = [
        show, film, showDup, filmDup, sameNameFilm, liveAction, curly, straight, seasonOne, seasonTwo, renamed, bare, bareTwin,
        koreanAnime, koreanDup, lonelyKorean, titan, titanOva, titanDup, golden, arcOne, arcTwo, heavenParent, heavenOne, heavenDup,
        beginnings, rebellion
      ]
      const name = new Map([
        [show, "show"], [film, "film"], [showDup, "showDup"], [filmDup, "filmDup"], [sameNameFilm, "sameNameFilm"], [liveAction, "liveAction"],
        [curly, "curly"], [straight, "straight"], [seasonOne, "seasonOne"], [seasonTwo, "seasonTwo"], [renamed, "renamed"], [bare, "bare"],
        [bareTwin, "bareTwin"], [koreanAnime, "koreanAnime"], [koreanDup, "koreanDup"], [lonelyKorean, "lonelyKorean"], [titan, "titan"],
        [titanOva, "titanOva"], [titanDup, "titanDup"], [golden, "golden"], [arcOne, "arcOne"], [arcTwo, "arcTwo"],
        [heavenParent, "heavenParent"], [heavenOne, "heavenOne"], [heavenDup, "heavenDup"], [beginnings, "beginnings"], [rebellion, "rebellion"]
      ])
      const items = yield* sql<{ id: number; category: string }>`SELECT id::int AS id, category::text FROM item WHERE id = ANY(${ids}::bigint[]) ORDER BY id`
      const external = yield* sql<{ source: string; item_id: number }>`
        SELECT source, item_id::int FROM item_external_id WHERE external_id IN ('zz-1', 'ttzz1', 'zz-77', 'zz-78', 'zz-79', 'zz-80', 'zz-81', 'zz-82', 'zz-83') ORDER BY source, external_id`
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
      counts: { merged: 8, refiled: 4, removed: 0 },
      items: [
        "show:anime", "film:anime", "sameNameFilm:anime", "liveAction:movie", "curly:anime", "seasonOne:anime", "seasonTwo:anime", "bareTwin:anime",
        "koreanAnime:anime", "lonelyKorean:movie", "titan:anime", "titanOva:anime", "golden:anime", "arcOne:anime", "arcTwo:anime",
        "heavenParent:anime", "heavenOne:anime", "beginnings:anime", "rebellion:anime"
      ],
      external: ["imdb:show", "tmdb_movie:bareTwin", "tmdb_movie:arcOne", "tmdb_movie:arcTwo", "tmdb_movie:heavenOne", "tmdb_movie:rebellion",
        "tmdb_tv:show", "tmdb_tv:seasonOne", "tmdb_tv:titan"],
      library: ["show:finished", "film:in_progress"],
      events: ["show"],
      ml: ["1:film:4", "2:film:5"]
    })
  })

  it("loads the id map from Fribb's file, linking each anime id to its TMDB and IMDb ids", async () => {
    const rows = await inRollback(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const doc = JSON.stringify([
        { type: "TV", mal_id: 290, anilist_id: 290, imdb_id: ["tt0286390"], themoviedb_id: { tv: 26209 }, season: { tmdb: 2 } },
        { type: "MOVIE", kitsu_id: 7, imdb_id: "tt0245429", themoviedb_id: { movie: 129 } },
        { type: "OVA", anidb_id: 3, imdb_id: ["not-an-id"], themoviedb_id: null },
        "junk"
      ])
      yield* sql`DELETE FROM anime_id_map`
      const [r] = yield* sql<{ n: number }>`SELECT load_anime_id_map(${doc}, 'v1') AS n`
      const map = yield* sql<{ row: string }>`
        SELECT concat_ws(':', key_source, key_id, tmdb_season, anime_source, anime_id) AS row FROM anime_id_map ORDER BY 1`
      const [src] = yield* sql<{ etag: string }>`SELECT etag FROM anime_id_map_source`
      return { loaded: r!.n, map: map.map((m) => m.row), etag: src!.etag }
    }))
    expect(rows).toEqual({
      loaded: 6,
      map: [
        "imdb:tt0245429:kitsu:7",
        "imdb:tt0286390:2:anilist:290",
        "imdb:tt0286390:2:mal:290",
        "tmdb_movie:129:kitsu:7",
        "tmdb_tv:26209:2:anilist:290",
        "tmdb_tv:26209:2:mal:290"
      ],
      etag: "v1"
    })
  })

  it("keeps the old id map when a new file would replace most of it", async () => {
    const result = await inRollback(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const entries = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ mal_id: i + 1, themoviedb_id: { movie: i + 1 } })))
      yield* sql`DELETE FROM anime_id_map`
      yield* sql`SELECT load_anime_id_map(${entries(10)}, 'v1')`
      const refused = yield* sql.withTransaction(sql`SELECT load_anime_id_map(${entries(5)}, 'v2')`).pipe(Effect.flip, Effect.as(true))
      const [kept] = yield* sql<{ links: number; etag: string }>`
        SELECT (SELECT count(*)::int FROM anime_id_map) AS links, (SELECT etag FROM anime_id_map_source) AS etag`
      return { refused, ...kept }
    }))
    expect(result).toEqual({ refused: true, links: 10, etag: "v1" })
  })

  it("folds an AniDB or Kitsu entry into the AniList entry its record names, and drops AniDB's entry for a whole film series", async () => {
    const result = await inRollback(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const item = (title: string, year: number, format: string, ids: ReadonlyArray<readonly [string, string]>) =>
        Effect.gen(function*() {
          const [row] = yield* sql<{ id: number }>`
            INSERT INTO item (category, title, year, language, genres, meta)
            VALUES ('anime', ${title}, ${year}, 'ja', '{}', ${JSON.stringify({ format })}::jsonb) RETURNING id::int AS id`
          for (const [source, id] of ids) {
            yield* sql`INSERT INTO item_external_id (source, external_id, item_id) VALUES (${source}, ${id}, ${row!.id})`
          }
          return row!.id
        })
      const listed = yield* item("Zz Presage Flower", 2017, "MOVIE", [["anilist", "zz-a1"], ["imdb", "tt-zz1"]])
      const anidbTwin = yield* item("Zz Gekijouban Presage", 2017, "MOVIE", [["anidb", "zz-d1"]])
      // The record lumps a 2015 show in with the 2017 film: a different work.
      yield* item("Zz Presage Show", 2015, "TV", [["kitsu", "zz-k2"]])
      yield* item("Zz Lost Butterfly", 2019, "MOVIE", [["mal", "zz-m5"], ["imdb", "tt-zz2"]])
      yield* item("Zz Heavens Feel Whole", 2017, "MOVIE", [["anidb", "zz-d3"]])
      const kept = yield* item("Zz Golden Age Whole", 2012, "MOVIE", [["anidb", "zz-d4"]])
      yield* item("Zz Golden Age I", 2012, "MOVIE", [["anilist", "zz-a6"], ["imdb", "tt-zz6"]])
      yield* item("Zz Golden Age II", 2012, "MOVIE", [["anilist", "zz-a7"], ["imdb", "tt-zz7"]])
      yield* sql`INSERT INTO anime_id_map (key_source, key_id, tmdb_season, anime_source, anime_id) VALUES
                 ('anidb', 'zz-d1', NULL, 'anilist', 'zz-a1'), ('kitsu', 'zz-k2', NULL, 'anilist', 'zz-a1'),
                 ('imdb', 'tt-zz1', NULL, 'anidb', 'zz-d3'), ('imdb', 'tt-zz2', NULL, 'anidb', 'zz-d3'),
                 ('imdb', 'tt-zz6', NULL, 'anidb', 'zz-d4'), ('imdb', 'tt-zz7', NULL, 'anidb', 'zz-d4')`
      const [u] = yield* sql<{ id: string }>`INSERT INTO app_user (name) VALUES ('anime-dups-test') RETURNING id::text`
      yield* sql`INSERT INTO user_item (user_id, item_id, status, updated_at) VALUES
                 (${u!.id}::uuid, ${anidbTwin}, 'finished', '2024-01-01'), (${u!.id}::uuid, ${kept}, 'want', '2024-01-01')`

      const [counts] = yield* sql<{ merged: number; refiled: number; removed: number }>`SELECT * FROM merge_anime_twins()`
      const titles = yield* sql<{ title: string }>`SELECT title FROM item WHERE title LIKE 'Zz %' ORDER BY title`
      const library = yield* sql<{ title: string; status: string }>`
        SELECT i.title, ui.status::text AS status FROM user_item ui JOIN item i ON i.id = ui.item_id
        WHERE ui.user_id = ${u!.id}::uuid ORDER BY i.title`
      const ids = yield* sql<{ source: string }>`SELECT source FROM item_external_id WHERE item_id = ${listed} ORDER BY source`
      return {
        counts: { ...counts },
        titles: titles.map((r) => r.title),
        library: library.map((r) => `${r.title}: ${r.status}`),
        ids: ids.map((r) => r.source)
      }
    }))
    expect(result).toEqual({
      counts: { merged: 1, refiled: 0, removed: 1 },
      titles: ["Zz Golden Age I", "Zz Golden Age II", "Zz Golden Age Whole", "Zz Lost Butterfly", "Zz Presage Flower", "Zz Presage Show"],
      library: ["Zz Golden Age Whole: want", "Zz Presage Flower: finished"],
      ids: ["anidb", "anilist", "imdb"]
    })
  })
})
