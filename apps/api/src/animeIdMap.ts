import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// Fribb's anime-lists maps anime ids (MAL, AniList, AniDB, Kitsu) to TMDB and IMDb ids, and is regenerated every few days.
export const ANIME_ID_MAP_URL = "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json"

/** Reloads anime_id_map when the published file has changed. Postgres parses the file: on Workers that would cost far more CPU than a request allows. */
export const refreshAnimeIdMap = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const [known] = yield* sql<{ etag: string }>`SELECT etag FROM anime_id_map_source`
  const res = yield* Effect.tryPromise(() => fetch(ANIME_ID_MAP_URL, { headers: known ? { "if-none-match": known.etag } : {} }))
  if (res.status === 304) return { loaded: null }
  if (!res.ok) return yield* Effect.fail(new Error(`anime id map: HTTP ${res.status}`))
  const body = yield* Effect.tryPromise(() => res.text())
  const [r] = yield* sql<{ loaded: number }>`SELECT load_anime_id_map(${body}, ${res.headers.get("etag") ?? ""}) AS loaded`
  return { loaded: r!.loaded }
})
