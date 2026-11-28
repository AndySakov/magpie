import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { refreshAnimeIdMap } from "../animeIdMap.ts"

export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient

  yield* sql`
    CREATE TABLE IF NOT EXISTS anime_id_map (
      key_source text NOT NULL,
      key_id text NOT NULL,
      tmdb_season int,
      anime_source text NOT NULL,
      anime_id text NOT NULL,
      PRIMARY KEY (key_source, key_id, anime_source, anime_id)
    )`
  yield* sql`CREATE TABLE IF NOT EXISTS anime_id_map_source (etag text NOT NULL, loaded_at timestamptz NOT NULL DEFAULT now())`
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
      ) k
      CROSS JOIN LATERAL (
        VALUES ('mal', e->>'mal_id'), ('anilist', e->>'anilist_id'), ('anidb', e->>'anidb_id'), ('kitsu', e->>'kitsu_id')
      ) a(source, id)
      WHERE jsonb_typeof(e) = 'object'
        AND (k.id ~ '^[1-9][0-9]*$' AND k.source <> 'imdb' OR k.id ~ '^tt[0-9]+$' AND k.source = 'imdb')
        AND a.id ~ '^[1-9][0-9]*$'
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
  yield* refreshAnimeIdMap

  // TMDB files anime as films and TV, so a title like Spirited Away also exists as anime. Each such film or show is folded
  // into its anime entry, found by id through anime_id_map or else by title. Japanese animation with no anime entry becomes
  // anime; Chinese and Korean animation stays where it is unless AniList or MAL lists it. The hourly sweep runs this again.
  // Titles compare without case, accents, spaces or punctuation: "Hell's Paradise" is "Hell’s Paradise", "Parasyte: The Maxim"
  // is "Parasyte -the maxim-". A title in Japanese script keys to '' and never matches. Names are schema-qualified because the
  // title indexes evaluate this with an empty search_path.
  yield* sql.unsafe(`
    CREATE OR REPLACE FUNCTION anime_title_key(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
      SELECT COALESCE(regexp_replace(lower(public.unaccent('public.unaccent'::regdictionary, t)), '[^a-z0-9]+', '', 'g'), '')
    $$`)
  yield* sql`CREATE INDEX IF NOT EXISTS item_anime_title_key ON item (anime_title_key(title)) WHERE category = 'anime'`
  yield* sql`CREATE INDEX IF NOT EXISTS item_anime_original_title_key ON item (anime_title_key(original_title)) WHERE category = 'anime'`
  yield* sql.unsafe(`
    CREATE OR REPLACE FUNCTION merge_anime_twins(OUT merged int, OUT refiled int) LANGUAGE plpgsql AS $$
    BEGIN
      merged := 0;
      refiled := 0;
      DROP TABLE IF EXISTS anime_twin;
      CREATE TEMP TABLE anime_twin AS
      WITH dup AS (
        -- East Asian animation, matched by id or title, plus anything the map ties to an anime by its TMDB id, matched by id only:
        -- TMDB files Cyberpunk: Edgerunners as English, and AniList lists it.
        SELECT id, category, title, original_title, year, bool_or(by_title) AS by_title FROM (
          SELECT id, category, title, original_title, year, true AS by_title FROM item
          WHERE category IN ('movie', 'tv') AND language IN ('ja', 'zh', 'cn', 'ko') AND 'animation' = ANY (genres)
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

      UPDATE item SET category = 'anime', updated_at = now()
      WHERE category IN ('movie', 'tv') AND language = 'ja' AND 'animation' = ANY (genres);
      GET DIAGNOSTICS refiled = ROW_COUNT;

      DROP TABLE anime_twin;
    END $$`)
  yield* sql`SELECT * FROM merge_anime_twins()`
})
