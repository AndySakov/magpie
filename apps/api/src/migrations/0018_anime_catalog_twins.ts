import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { refreshAnimeIdMap } from "../animeIdMap.ts"

// Merges anime the catalog holds twice (an AniDB or Kitsu entry beside the AniList and MAL one) and removes AniDB entries
// for whole film series whose films are each in the catalog.
export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(`
    CREATE OR REPLACE FUNCTION load_anime_id_map(doc text, tag text) RETURNS int LANGUAGE plpgsql AS $$
    DECLARE n int; prev int;
    BEGIN
      SELECT count(*) INTO prev FROM anime_id_map;
      DELETE FROM anime_id_map;
      INSERT INTO anime_id_map (key_source, key_id, tmdb_season, anime_source, anime_id)
      SELECT k.source, k.id, k.season, a.source, a.id
      FROM jsonb_array_elements(doc::jsonb) e
      CROSS JOIN LATERAL (
        SELECT CASE WHEN jsonb_typeof(e->'season'->'tmdb') = 'number' THEN (e->'season'->>'tmdb')::numeric::int END AS season
      ) s
      CROSS JOIN LATERAL (
        SELECT 'tmdb_movie' AS source, e->'themoviedb_id'->>'movie' AS id, NULL::int AS season
        UNION ALL SELECT 'tmdb_tv', e->'themoviedb_id'->>'tv', s.season
        UNION ALL SELECT 'imdb', i, s.season FROM jsonb_array_elements_text(
          CASE jsonb_typeof(e->'imdb_id') WHEN 'array' THEN e->'imdb_id' WHEN 'string' THEN jsonb_build_array(e->'imdb_id') ELSE '[]' END) i
        -- One record ties an AniDB or Kitsu entry to its AniList and MAL entries, for entries the catalog holds twice.
        UNION ALL SELECT 'anidb', e->>'anidb_id', NULL
        UNION ALL SELECT 'kitsu', e->>'kitsu_id', NULL
      ) k
      CROSS JOIN LATERAL (
        VALUES ('mal', e->>'mal_id'), ('anilist', e->>'anilist_id'), ('anidb', e->>'anidb_id'), ('kitsu', e->>'kitsu_id')
      ) a(source, id)
      WHERE jsonb_typeof(e) = 'object'
        AND (k.id ~ '^[1-9][0-9]*$' AND k.source <> 'imdb' OR k.id ~ '^tt[0-9]+$' AND k.source = 'imdb')
        AND a.id ~ '^[1-9][0-9]*$'
        AND (k.source NOT IN ('anidb', 'kitsu') OR a.source IN ('anilist', 'mal'))
      ON CONFLICT DO NOTHING;
      GET DIAGNOSTICS n = ROW_COUNT;
      -- The map decides which titles get merged and deleted. A file that shrinks or grows this much is broken, not updated.
      IF prev > 0 AND (n < prev * 0.8 OR n > prev * 1.5) THEN
        RAISE EXCEPTION 'anime id map: % links where there were %, keeping the old map', n, prev;
      END IF;
      DELETE FROM anime_id_map_source;
      INSERT INTO anime_id_map_source (etag) VALUES (tag);
      RETURN n;
    END $$`)
  // The map now holds more links, which the loader's size check would refuse as a broken file: load it from empty.
  yield* sql`DELETE FROM anime_id_map`
  yield* sql`DELETE FROM anime_id_map_source`
  yield* refreshAnimeIdMap

  yield* sql`DROP FUNCTION IF EXISTS merge_anime_twins()`
  yield* sql.unsafe(`
    CREATE FUNCTION merge_anime_twins(OUT merged int, OUT refiled int, OUT removed int) LANGUAGE plpgsql AS $$
    BEGIN
      merged := 0;
      refiled := 0;
      removed := 0;
      DROP TABLE IF EXISTS anime_twin;
      CREATE TEMP TABLE anime_twin AS
      WITH dup AS (
        -- East Asian animation, matched by id or title, plus anything the map ties to an anime by its TMDB id, matched by id only:
        -- TMDB files Cyberpunk: Edgerunners as English, and AniList lists it.
        SELECT id, category, title, original_title, year, bool_or(by_title) AS by_title FROM (
          SELECT id, category, title, original_title, year, true AS by_title FROM item
          WHERE category IN ('movie', 'tv') AND language IN ('ja', 'zh', 'cn', 'ko') AND 'animation' = ANY (genres)
            AND (meta->>'tmdb_animation') IS DISTINCT FROM 'false'
          UNION ALL
          SELECT i.id, i.category, i.title, i.original_title, i.year, false FROM item i
          JOIN item_external_id x ON x.item_id = i.id AND x.source IN ('tmdb_movie', 'tmdb_tv')
          JOIN anime_id_map m ON m.key_source = x.source AND m.key_id = x.external_id
          WHERE i.category IN ('movie', 'tv')
        ) c GROUP BY id, category, title, original_title, year
      ),
      id_match AS (
        -- TMDB files a show's OVAs, specials and later seasons under the show's id, so a show matches only a first season
        -- and a film only a film.
        SELECT DISTINCT ON (d.id) d.id AS dup, a.id AS twin
        FROM dup d
        JOIN item_external_id x ON x.item_id = d.id AND x.source IN ('tmdb_movie', 'tmdb_tv', 'imdb')
        JOIN anime_id_map m ON m.key_source = x.source AND m.key_id = x.external_id
        JOIN item_external_id ax ON ax.source = m.anime_source AND ax.external_id = m.anime_id
        JOIN item a ON a.id = ax.item_id AND a.category = 'anime'
        -- Film series share ids across parts (Madoka Part III maps to Part 1), so a film must also match the year exactly.
        WHERE CASE d.category
                WHEN 'movie' THEN (a.year IS NULL OR d.year IS NULL OR a.year = d.year)
                  AND x.source <> 'tmdb_tv' AND COALESCE(a.meta->>'format', '') NOT IN ('TV', 'TV_SHORT')
                ELSE (a.year IS NULL OR d.year IS NULL OR abs(a.year - d.year) <= 1)
                  AND x.source <> 'tmdb_movie' AND COALESCE(m.tmdb_season, 1) = 1 AND COALESCE(a.meta->>'format', 'TV') IN ('TV', 'TV_SHORT', 'ONA', 'UNKNOWN')
              END
        ORDER BY d.id, (x.source <> 'imdb') DESC, (anime_title_key(a.title) = anime_title_key(d.title)) DESC,
                 abs(COALESCE(a.year, 0) - COALESCE(d.year, 0)), a.popularity DESC NULLS LAST, a.id
      ),
      -- Several films or shows claiming one anime entry are different works the map lumps together: none of them is its twin.
      by_id AS (SELECT dup, twin FROM (SELECT *, count(*) OVER (PARTITION BY twin) AS n FROM id_match) c WHERE n = 1),
      dup_key AS (
        SELECT d.*, anime_title_key(t) AS k FROM dup d, unnest(ARRAY[d.title, d.original_title]) AS t
        WHERE d.by_title AND anime_title_key(t) <> ''
      ),
      title_match AS (
        SELECT d.id AS dup, a.id AS twin,
               -- Same title, year and format outranks the id map; a looser title match only fills in where the map has nothing.
               CASE WHEN a.year = d.year AND CASE d.category WHEN 'movie' THEN a.meta->>'format' = 'MOVIE' ELSE a.meta->>'format' IN ('TV', 'TV_SHORT', 'ONA') END
                    THEN 1 ELSE 3 END AS rank,
               lower(a.title) = lower(d.title) AS exact,
               COALESCE((a.meta->>'format' = 'MOVIE') = (d.category = 'movie'), false) AS same_format,
               abs(COALESCE(a.year, 0) - COALESCE(d.year, 0)) AS year_gap,
               a.popularity
        FROM dup_key d
        JOIN item a ON a.category = 'anime' AND (anime_title_key(a.title) = d.k OR anime_title_key(a.original_title) = d.k)
        WHERE (a.year IS NULL OR d.year IS NULL OR abs(a.year - d.year) <= 1)
          -- A film never folds into a series or a series into a film: Clannad the film is not Clannad the show.
          AND NOT COALESCE((d.category = 'movie' AND a.meta->>'format' = 'TV') OR (d.category = 'tv' AND a.meta->>'format' = 'MOVIE'), false)
      ),
      pick AS (
        SELECT DISTINCT ON (dup) dup, twin FROM (
          SELECT dup, twin, rank, exact, same_format, year_gap, popularity FROM title_match
          UNION ALL SELECT dup, twin, 2, true, true, 0, NULL FROM by_id
        ) c
        ORDER BY dup, rank, exact DESC, same_format DESC, year_gap, popularity DESC NULLS LAST, twin
      )
      SELECT dup, twin FROM (SELECT *, count(*) OVER (PARTITION BY twin) AS n FROM pick) c WHERE n = 1;

      -- The anime databases list some titles twice: an AniDB or Kitsu entry beside the AniList and MAL one. An entry with
      -- neither an AniList nor a MAL id folds into the one entry its id map record names, when format and year agree. Some
      -- records lump different works together, which the format and year checks catch.
      INSERT INTO anime_twin (dup, twin)
      SELECT dup, min(twin) FROM (
        SELECT DISTINCT u.id AS dup, a.id AS twin
        FROM item u
        JOIN item_external_id ux ON ux.item_id = u.id AND ux.source IN ('anidb', 'kitsu')
        JOIN anime_id_map m ON m.key_source = ux.source AND m.key_id = ux.external_id
        JOIN item_external_id ax ON ax.source = m.anime_source AND ax.external_id = m.anime_id
        JOIN item a ON a.id = ax.item_id AND a.category = 'anime' AND a.id <> u.id
        WHERE u.category = 'anime'
          AND NOT EXISTS (SELECT 1 FROM item_external_id x WHERE x.item_id = u.id AND x.source IN ('anilist', 'mal'))
          AND NOT EXISTS (SELECT 1 FROM anime_twin t WHERE t.twin = u.id)
          AND (COALESCE(u.meta->>'format', 'UNKNOWN') = COALESCE(a.meta->>'format', 'UNKNOWN')
               OR 'UNKNOWN' IN (COALESCE(u.meta->>'format', 'UNKNOWN'), COALESCE(a.meta->>'format', 'UNKNOWN')))
          AND (u.year IS NULL OR a.year IS NULL OR abs(u.year - a.year) <= 1)
      ) c GROUP BY dup HAVING count(*) = 1;
      ANALYZE anime_twin;

      IF EXISTS (SELECT 1 FROM anime_twin) THEN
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
      END IF;

      -- IMDb tags some live action as animation (Godzilla vs. Hedorah has animated scenes), so only TMDB's word counts.
      -- Titles without a TMDB id have nothing to check against.
      UPDATE item i SET category = 'anime', updated_at = now()
      WHERE i.category IN ('movie', 'tv') AND i.language = 'ja' AND 'animation' = ANY (i.genres)
        AND (i.meta->>'tmdb_animation' = 'true'
             OR NOT EXISTS (SELECT 1 FROM item_external_id e WHERE e.item_id = i.id AND e.source IN ('tmdb_movie', 'tmdb_tv')));
      GET DIAGNOSTICS refiled = ROW_COUNT;

      -- AniDB lists some film series once as a whole (Kizumonogatari, Berserk: The Golden Age Arc). Once every film it covers
      -- is in the catalog on its own, the whole goes, unless a member has it.
      DELETE FROM item u
      WHERE u.category = 'anime'
        AND u.id IN (
          SELECT ux.item_id FROM item_external_id ux
          JOIN anime_id_map m ON m.key_source = 'imdb' AND m.anime_source = 'anidb' AND m.anime_id = ux.external_id
          WHERE ux.source = 'anidb'
          GROUP BY ux.item_id
          HAVING count(DISTINCT m.key_id) >= 2 AND bool_and(EXISTS (
            SELECT 1 FROM item_external_id k
            JOIN item_external_id l ON l.item_id = k.item_id AND l.source IN ('anilist', 'mal')
            WHERE k.source = 'imdb' AND k.external_id = m.key_id AND k.item_id <> ux.item_id))
        )
        AND NOT EXISTS (SELECT 1 FROM item_external_id x WHERE x.item_id = u.id AND x.source IN ('anilist', 'mal', 'imdb'))
        AND NOT EXISTS (SELECT 1 FROM user_item ui WHERE ui.item_id = u.id)
        AND NOT EXISTS (SELECT 1 FROM event ev WHERE ev.item_id = u.id);
      GET DIAGNOSTICS removed = ROW_COUNT;

      DROP TABLE anime_twin;
    END $$`)
  yield* sql`SELECT * FROM merge_anime_twins()`
})
