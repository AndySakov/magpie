import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  // TMDB files Japanese animation as films and TV, so a title like Spirited Away also exists as anime. Each such film or show
  // is folded into its anime entry, or becomes anime when there is none. The hourly sweep runs this again for new titles.
  // Titles compare without case, accents, spaces or punctuation: "Hell's Paradise" is "Hell’s Paradise", "Parasyte: The Maxim"
  // is "Parasyte -the maxim-". A title in Japanese script keys to '' and never matches.
  yield* sql.unsafe(`
    CREATE OR REPLACE FUNCTION anime_title_key(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
      SELECT COALESCE(regexp_replace(lower(unaccent(t)), '[^a-z0-9]+', '', 'g'), '')
    $$`)
  yield* sql.unsafe(`
    CREATE OR REPLACE FUNCTION merge_anime_twins(OUT merged int, OUT refiled int) LANGUAGE plpgsql AS $$
    BEGIN
      merged := 0;
      refiled := 0;
      IF NOT EXISTS (SELECT 1 FROM item WHERE category IN ('movie', 'tv') AND language = 'ja' AND 'animation' = ANY (genres)) THEN
        RETURN;
      END IF;
      DROP TABLE IF EXISTS anime_twin;
      CREATE TEMP TABLE anime_twin AS
      WITH dup AS (
        SELECT id, category, title, original_title, year FROM item
        WHERE category IN ('movie', 'tv') AND language = 'ja' AND 'animation' = ANY (genres)
      ),
      dup_key AS (
        SELECT d.*, anime_title_key(t) AS k FROM dup d, unnest(ARRAY[d.title, d.original_title]) AS t WHERE anime_title_key(t) <> ''
      ),
      anime_key AS (
        SELECT a.id, a.title, a.year, a.meta, a.popularity, anime_title_key(t) AS k FROM item a, unnest(ARRAY[a.title, a.original_title]) AS t
        WHERE a.category = 'anime' AND anime_title_key(t) <> ''
      )
      SELECT DISTINCT ON (d.id) d.id AS dup, a.id AS twin
      FROM dup_key d JOIN anime_key a ON a.k = d.k
      WHERE (a.year IS NULL OR d.year IS NULL OR abs(a.year - d.year) <= 1)
        -- A film never folds into a series or a series into a film: Clannad the film is not Clannad the show.
        AND NOT COALESCE((d.category = 'movie' AND a.meta->>'format' = 'TV') OR (d.category = 'tv' AND a.meta->>'format' = 'MOVIE'), false)
      ORDER BY d.id,
               (lower(a.title) = lower(d.title)) DESC,
               COALESCE((a.meta->>'format' = 'MOVIE') = (d.category = 'movie'), false) DESC,
               abs(COALESCE(a.year, 0) - COALESCE(d.year, 0)),
               a.popularity DESC NULLS LAST,
               a.id;

      -- TMDB and IMDb ids now lead to the anime entry, so imports, syncs and searches find it there instead of re-adding it.
      UPDATE item_external_id e SET item_id = t.twin FROM anime_twin t WHERE e.item_id = t.dup;

      -- A member with both copies keeps the most recently updated one.
      DELETE FROM user_item u USING (
        SELECT x.user_id, x.item_id,
               row_number() OVER (PARTITION BY x.user_id, COALESCE(t.twin, x.item_id) ORDER BY x.updated_at DESC, (t.twin IS NULL) DESC) AS rn
        FROM user_item x LEFT JOIN anime_twin t ON t.dup = x.item_id
        WHERE x.item_id IN (SELECT dup FROM anime_twin UNION SELECT twin FROM anime_twin)
      ) r
      WHERE r.rn > 1 AND u.user_id = r.user_id AND u.item_id = r.item_id;
      UPDATE user_item u SET item_id = t.twin FROM anime_twin t WHERE u.item_id = t.dup;
      UPDATE event e SET item_id = t.twin FROM anime_twin t WHERE e.item_id = t.dup;

      DELETE FROM ml_rating m USING (
        SELECT x.item_id, x.ml_user,
               row_number() OVER (PARTITION BY x.ml_user, COALESCE(t.twin, x.item_id) ORDER BY (t.twin IS NULL) DESC, x.item_id) AS rn
        FROM ml_rating x LEFT JOIN anime_twin t ON t.dup = x.item_id
        WHERE x.item_id IN (SELECT dup FROM anime_twin UNION SELECT twin FROM anime_twin)
      ) r
      WHERE r.rn > 1 AND m.item_id = r.item_id AND m.ml_user = r.ml_user;
      UPDATE ml_rating m SET item_id = t.twin FROM anime_twin t WHERE m.item_id = t.dup;

      DELETE FROM item i USING anime_twin t WHERE i.id = t.dup;
      GET DIAGNOSTICS merged = ROW_COUNT;

      UPDATE item SET category = 'anime', updated_at = now()
      WHERE category IN ('movie', 'tv') AND language = 'ja' AND 'animation' = ANY (genres);
      GET DIAGNOSTICS refiled = ROW_COUNT;

      DROP TABLE anime_twin;
    END $$`)
  yield* sql`SELECT * FROM merge_anime_twins()`
})
