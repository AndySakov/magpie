import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { type Media, Tmdb } from "./Tmdb.ts"

/**
 * Asks TMDB whether Japanese titles tagged as animation really are, so merge_anime_twins only refiles real anime. A title
 * already refiled that TMDB says is live action goes back to films or TV. Titles AniList or MAL list stay anime.
 */
export const checkAnimation = Effect.fn("checkAnimation")(function*(budget: number) {
  const sql = yield* SqlClient.SqlClient
  const tmdb = yield* Tmdb
  const rows = yield* sql<{ id: number; category: string; media: Media; tmdb: string }>`
    SELECT i.id::int AS id, i.category::text AS category, substr(x.source, 6) AS media, x.external_id AS tmdb FROM item i
    JOIN LATERAL (
      SELECT source, external_id FROM item_external_id
      WHERE item_id = i.id AND source IN ('tmdb_movie', 'tmdb_tv')
      ORDER BY source = 'tmdb_' || i.category::text DESC, source = 'tmdb_movie' DESC LIMIT 1
    ) x ON true
    WHERE i.language = 'ja' AND 'animation' = ANY (i.genres) AND NOT (i.meta ? 'tmdb_animation')
      AND (i.category IN ('movie', 'tv')
           OR (i.category = 'anime' AND NOT EXISTS (
             SELECT 1 FROM item_external_id e WHERE e.item_id = i.id AND e.source IN ('anilist', 'mal'))))
    ORDER BY i.popularity DESC NULLS LAST
    LIMIT ${budget}`
  let moved = 0
  for (const r of rows) {
    const animated = yield* Effect.result(tmdb.isAnimation(r.media, r.tmdb))
    if (animated._tag === "Failure") {
      yield* Effect.logWarning(`anime check: TMDB failed for item ${r.id}`, animated.failure.message)
      continue
    }
    const back = !animated.success && r.category === "anime"
    yield* sql`
      UPDATE item SET meta = meta || jsonb_build_object('tmdb_animation', ${animated.success}::boolean),
                      category = CASE WHEN ${back} THEN ${r.media}::category ELSE category END,
                      updated_at = CASE WHEN ${back} THEN now() ELSE updated_at END
      WHERE id = ${r.id}`
    if (back) moved++
  }
  return { checked: rows.length, moved }
})
