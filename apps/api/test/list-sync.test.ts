import { PgClient } from "@effect/sql-pg"
import type { ListService, ListSyncResult, UserId } from "@magpie/contract"
import { Effect, Layer, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { fileURLToPath } from "node:url"
import { beforeEach, describe, expect, it } from "vitest"
import { Enrich } from "../src/Enrich.ts"
import { type Budget, type ListClient, ListApi, type ListState, type RemoteEntry } from "../src/ListApi.ts"
import { Library } from "../src/Library.ts"
import { ListSync } from "../src/ListSync.ts"
import { API } from "./client.ts"

// Needs the local database with an ingested catalog, like the e2e tests: API_URL=http://localhost:3000 pnpm test
const run = API ? describe : describe.skip

// Catalog titles with both AniList and MAL ids. Brotherhood's ids are 5114 on both.
const BEBOP = 1
const DEATH_NOTE = 1535
const BROTHERHOOD = 5114
// An AniList title missing from the catalog, which the fake Enrich adds, and a MAL title nobody knows.
const NEW_ANILIST = 999001
const NEW_MAL = 999002
const UNKNOWN_MAL = 999003

const at = (iso: string) => new Date(iso)
const entry = (id: number, status: ListState["status"], rating: number | null, progress: number | null, iso: string, malId: number | null = id): RemoteEntry => ({
  id,
  malId,
  state: { status, rating, progress, updatedAt: at(iso) }
})

let remote: Record<ListService, Map<number, RemoteEntry>>
let writes: Record<ListService, Array<string>>
let enriched: Array<ReadonlyArray<number>>
let lookups: Array<ReadonlyArray<number>>

const describeState = (s: ListState) => `${s.status}:${s.rating ?? "-"}:${s.progress ?? "-"}`

const malClient: ListClient = {
  configured: true,
  authorizeUrl: (state) => `https://example.test/mal?state=${state}`,
  exchange: (_code, _verifier, budget: Budget) =>
    budget.take.pipe(Effect.as({ accessToken: "t1", refreshToken: "r1", expiresAt: new Date(Date.now() + 30 * 86_400_000) })),
  refresh: (_token, budget: Budget) => budget.take.pipe(Effect.as({ accessToken: "t2", refreshToken: "r2", expiresAt: null })),
  username: (_token, budget: Budget) => budget.take.pipe(Effect.as("tester")),
  list: (_token, budget: Budget) => budget.take.pipe(Effect.andThen(Effect.sync(() => [...remote.mal.values()]))),
  push: (_token, entries, budget: Budget) =>
    Effect.gen(function*() {
      let written = 0
      for (const e of entries) {
        if (budget.left <= 0) break
        yield* budget.take
        remote.mal.set(e.id, { id: e.id, malId: e.id, state: { ...e.state, updatedAt: new Date() } })
        writes.mal.push(`${e.id}=${describeState(e.state)}`)
        written++
      }
      return written
    }),
  remove: (_token, ids, budget: Budget) =>
    Effect.gen(function*() {
      for (const id of ids) {
        yield* budget.take
        remote.mal.delete(id)
        writes.mal.push(`${id}=removed`)
      }
      return ids.length
    })
}

// AniList list entry ids, kept apart from media ids so a mix-up shows.
const ENTRY = 100_000_000

const TO_ANILIST = { want: "PLANNING", in_progress: "CURRENT", finished: "COMPLETED", dropped: "DROPPED" } as const
const FROM_ANILIST: Record<string, ListState["status"]> = { PLANNING: "want", CURRENT: "in_progress", COMPLETED: "finished", DROPPED: "dropped" }

// What the browser reads from AniList: the user's list, each entry with its media.
const aniListReply = () => ({
  data: {
    MediaListCollection: {
      lists: [{
        entries: [...remote.anilist.values()].map((e) => ({
          id: ENTRY + e.id,
          mediaId: e.id,
          status: e.state.status ? TO_ANILIST[e.state.status] : null,
          score: (e.state.rating ?? 0) * 20,
          progress: e.state.progress ?? 0,
          updatedAt: Math.floor(e.state.updatedAt.getTime() / 1000),
          media: { id: e.id, idMal: e.malId }
        }))
      }]
    }
  }
})

// What the browser does with the mutations the server hands back.
const sendToAniList = (mutation: string) => {
  for (const m of mutation.matchAll(/DeleteMediaListEntry\(id: (\d+)\)/g)) {
    const id = Number(m[1]) - ENTRY
    remote.anilist.delete(id)
    writes.anilist.push(`${id}=removed`)
  }
  for (const m of mutation.matchAll(/SaveMediaListEntry\(mediaId: (\d+)(?:, status: (\w+))?, scoreRaw: (\d+), progress: (\d+)\)/g)) {
    const id = Number(m[1])
    const state: ListState = {
      status: m[2] ? FROM_ANILIST[m[2]]! : null,
      rating: Number(m[3]) > 0 ? Number(m[3]) / 20 : null,
      progress: Number(m[4]) > 0 ? Number(m[4]) : null,
      updatedAt: new Date()
    }
    remote.anilist.set(id, { id, malId: remote.anilist.get(id)?.malId ?? null, state })
    writes.anilist.push(`${id}=${describeState(state)}`)
  }
}

/** One sync as the web app runs it: read AniList, answer the server's request for media, send its writes to AniList. */
const browserSync = (
  lists: ListSync["Service"],
  userId: UserId,
  opts?: { readonly withAniList?: boolean; readonly extraMedia?: ReadonlyArray<unknown>; readonly dropWrites?: boolean }
) =>
  Effect.gen(function*() {
    const anilist = opts?.withAniList === false ? undefined : aniListReply()
    let reply = yield* lists.sync(userId, { anilist })
    if (reply._tag === "ListSyncNeedsMedia") {
      lookups.push(reply.mal)
      reply = yield* lists.sync(userId, { anilist, media: opts?.extraMedia ?? [] })
    }
    if (reply._tag !== "ListSyncDone") throw new Error("asked for media twice")
    if (!opts?.dropWrites) for (const m of reply.anilistWrites) sendToAniList(m)
    return reply.result as ListSyncResult
  })

const fakeEnrich = Layer.effect(
  Enrich,
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    return Enrich.of({
      search: () => Effect.succeed([]),
      persistAniList: (media) =>
        Effect.gen(function*() {
          const ids = media.map((m) => (m as { id: number }).id)
          enriched.push(ids)
          if (!ids.includes(NEW_ANILIST)) return 0
          const [item] = yield* sql<{ id: number }>`INSERT INTO item (category, title) VALUES ('anime', 'Sync Test Show') RETURNING id::int AS id`
          yield* sql`INSERT INTO item_external_id (source, external_id, item_id)
                     VALUES ('anilist', ${String(NEW_ANILIST)}, ${item!.id}), ('mal', ${String(NEW_MAL)}, ${item!.id})`
          return 1
        }).pipe(Effect.orDie)
    })
  })
)

process.loadEnvFile(fileURLToPath(new URL("../../../.env", import.meta.url)))
const db = PgClient.layer({ url: Redacted.make(process.env.DATABASE_URL!), maxConnections: 2 })
const layer = ListSync.layer.pipe(
  Layer.provideMerge(Library.layer),
  Layer.provide(fakeEnrich),
  Layer.provide(Layer.succeed(ListApi, ListApi.of({ mal: malClient, anilist: { configured: true, authorizeUrl: () => "https://example.test/anilist" } }))),
  Layer.provideMerge(db)
)

class Rollback {
  constructor(readonly value: unknown) {}
}

type Ctx = { readonly userId: UserId; readonly lists: ListSync["Service"]; readonly library: Library["Service"]; readonly sql: SqlClient.SqlClient }

// Each test runs in one transaction that is always rolled back, with a fresh user connected to MAL and AniList.
const isolated = <A>(body: (ctx: Ctx) => Effect.Effect<A, unknown, ListSync | Library | SqlClient.SqlClient>) =>
  Effect.runPromise(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const lists = yield* ListSync
    const library = yield* Library
    return yield* sql.withTransaction(Effect.gen(function*() {
      const [u] = yield* sql<{ id: string }>`INSERT INTO app_user (name) VALUES ('list-sync-test') RETURNING id::text`
      const userId = u!.id as UserId
      yield* sql`INSERT INTO list_connection (user_id, service, access_token, refresh_token, expires_at)
                 VALUES (${userId}::uuid, 'mal', 't1', 'r1', now() + interval '20 days'), (${userId}::uuid, 'anilist', 't1', NULL, now() + interval '300 days')`
      return yield* Effect.flatMap(body({ userId, lists, library, sql }), (a) => Effect.fail(new Rollback(a)))
    }))
  }).pipe(
    Effect.catchIf((e): e is Rollback => e instanceof Rollback, (e) => Effect.succeed(e.value as A)),
    Effect.provide(layer)
  )) as Promise<A>

const shelf = (sql: SqlClient.SqlClient, userId: UserId) =>
  sql<{ row: string }>`SELECT i.title || ':' || COALESCE(ui.status::text, '-') || ':' || COALESCE(ui.rating::text, '-') || ':' || COALESCE(ui.progress::text, '-') AS row
                       FROM user_item ui JOIN item i ON i.id = ui.item_id WHERE ui.user_id::text = ${userId} ORDER BY 1`.pipe(
    Effect.map((rows) => rows.map((r) => r.row))
  )

const itemId = (sql: SqlClient.SqlClient, anilistId: number) =>
  sql<{ id: number }>`SELECT item_id::int AS id FROM item_external_id WHERE source = 'anilist' AND external_id = ${String(anilistId)}`.pipe(
    Effect.map((rows) => rows[0]!.id)
  )

run("list sync", () => {
  beforeEach(() => {
    remote = {
      mal: new Map([[DEATH_NOTE, entry(DEATH_NOTE, "in_progress", null, 5, "2024-02-01T00:00:00Z")], [UNKNOWN_MAL, entry(UNKNOWN_MAL, "want", null, null, "2024-02-01T00:00:00Z")]]),
      anilist: new Map([
        [BROTHERHOOD, entry(BROTHERHOOD, "want", null, null, "2024-01-01T00:00:00Z")],
        [NEW_ANILIST, entry(NEW_ANILIST, "finished", 4, 12, "2024-01-15T00:00:00Z", NEW_MAL)]
      ])
    }
    writes = { mal: [], anilist: [] }
    enriched = []
    lookups = []
  })

  it("first sync brings Magpie and both lists to the same titles, adding what the catalog lacks", async () => {
    const [result, rows] = await isolated(({ lists, library, sql, userId }) =>
      Effect.gen(function*() {
        yield* library.applyAll(userId, [{
          itemId: (yield* itemId(sql, BEBOP)) as never,
          change: { status: "finished", rating: 4.5 },
          origin: { source: "test", sourceEventId: "bebop", occurredAt: at("2024-03-01T00:00:00Z") }
        }])
        return [yield* browserSync(lists, userId), yield* shelf(sql, userId)] as const
      }))
    expect(rows).toEqual([
      "Cowboy Bebop:finished:4.5:-",
      "Death Note:in_progress:-:5",
      "Fullmetal Alchemist: Brotherhood:want:-:-",
      "Sync Test Show:finished:4:12"
    ])
    expect(writes.mal.sort()).toEqual([`${BEBOP}=finished:4.5:-`, `${BROTHERHOOD}=want:-:-`, `${NEW_MAL}=finished:4:12`].sort())
    expect(writes.anilist.sort()).toEqual([`${BEBOP}=finished:4.5:-`, `${DEATH_NOTE}=in_progress:-:5`].sort())
    expect({ ...result }).toEqual({ pulled: 3, pushed: 5, added: 1, unmatched: 1, pending: 0 })
    expect({ lookups, enriched }).toEqual({ lookups: [[UNKNOWN_MAL]], enriched: [[NEW_ANILIST]] })
  })

  it("a second sync with nothing changed writes nothing and doesn't look up unmatched titles again", async () => {
    const second = await isolated(({ lists, userId }) =>
      Effect.gen(function*() {
        yield* browserSync(lists, userId)
        writes = { mal: [], anilist: [] }
        enriched = []
        lookups = []
        return yield* browserSync(lists, userId)
      }))
    expect({ ...second }).toEqual({ pulled: 0, pushed: 0, added: 0, unmatched: 1, pending: 0 })
    expect(writes).toEqual({ mal: [], anilist: [] })
    expect({ lookups, enriched }).toEqual({ lookups: [], enriched: [] })
  })

  it("the newest edit wins and reaches the other list, even when it moves a title back", async () => {
    const rows = await isolated(({ lists, sql, userId }) =>
      Effect.gen(function*() {
        yield* browserSync(lists, userId)
        writes = { mal: [], anilist: [] }
        // A rewatch on MAL: finished in Magpie, watching again with a lower episode count.
        remote.mal.set(NEW_MAL, entry(NEW_MAL, "in_progress", 4, 2, new Date(Date.now() + 60_000).toISOString()))
        yield* browserSync(lists, userId)
        return yield* shelf(sql, userId)
      }))
    expect(rows).toContain("Sync Test Show:in_progress:4:2")
    expect(writes).toEqual({ mal: [], anilist: [`${NEW_ANILIST}=in_progress:4:2`] })
  })

  it("an edit in Magpie after the sync goes out to both lists", async () => {
    await isolated(({ lists, library, sql, userId }) =>
      Effect.gen(function*() {
        yield* browserSync(lists, userId)
        writes = { mal: [], anilist: [] }
        yield* library.update(userId, (yield* itemId(sql, BROTHERHOOD)) as never, { status: "in_progress", progress: 3 } as never)
        yield* browserSync(lists, userId)
      }))
    expect(writes).toEqual({ mal: [`${BROTHERHOOD}=in_progress:-:3`], anilist: [`${BROTHERHOOD}=in_progress:-:3`] })
  })

  it("without AniList's list, syncs MAL and leaves AniList alone", async () => {
    const result = await isolated(({ lists, userId }) => browserSync(lists, userId, { withAniList: false }))
    expect(writes.anilist).toEqual([])
    expect({ ...result }).toEqual({ pulled: 1, pushed: 0, added: 0, unmatched: 1, pending: 0 })
  })

  it("ignores media the browser sends for titles the sync didn't ask about", async () => {
    await isolated(({ lists, userId }) => browserSync(lists, userId, { extraMedia: [{ id: 424242, idMal: 434343 }, { id: 777, idMal: UNKNOWN_MAL }] }))
    expect(enriched).toEqual([[NEW_ANILIST, 777]])
  })

  it("a title removed in Magpie comes off both lists, once", async () => {
    const [rows, third] = await isolated(({ lists, library, sql, userId }) =>
      Effect.gen(function*() {
        yield* browserSync(lists, userId)
        writes = { mal: [], anilist: [] }
        yield* library.update(userId, (yield* itemId(sql, BROTHERHOOD)) as never, { status: null } as never)
        yield* browserSync(lists, userId)
        const after = writes
        writes = { mal: [], anilist: [] }
        yield* browserSync(lists, userId)
        return [{ after, rows: yield* shelf(sql, userId) }, writes] as const
      }))
    expect(rows.after).toEqual({ mal: [`${BROTHERHOOD}=removed`], anilist: [`${BROTHERHOOD}=removed`] })
    expect(rows.rows).toContain("Fullmetal Alchemist: Brotherhood:-:-:-")
    expect(third).toEqual({ mal: [], anilist: [] })
  })

  it("a title swiped away in the deck, never on the shelf, stays on the lists", async () => {
    const rows = await isolated(({ lists, library, sql, userId }) =>
      Effect.gen(function*() {
        yield* library.apply(userId, (yield* itemId(sql, DEATH_NOTE)) as never, { interest: -1 })
        yield* browserSync(lists, userId)
        return yield* shelf(sql, userId)
      }))
    expect(writes.mal.filter((w) => w.endsWith("=removed"))).toEqual([])
    expect(rows).toContain("Death Note:in_progress:-:5")
  })

  it("a list edit after the removal brings the title back", async () => {
    const rows = await isolated(({ lists, library, sql, userId }) =>
      Effect.gen(function*() {
        yield* browserSync(lists, userId)
        yield* library.update(userId, (yield* itemId(sql, BROTHERHOOD)) as never, { status: null } as never)
        remote.mal.set(BROTHERHOOD, entry(BROTHERHOOD, "in_progress", null, 7, new Date(Date.now() + 60_000).toISOString()))
        writes = { mal: [], anilist: [] }
        yield* browserSync(lists, userId)
        return yield* shelf(sql, userId)
      }))
    expect(rows).toContain("Fullmetal Alchemist: Brotherhood:in_progress:-:7")
    expect(writes).toEqual({ mal: [], anilist: [`${BROTHERHOOD}=in_progress:-:7`] })
  })

  it("a removal doesn't reach a list connected after it", async () => {
    await isolated(({ lists, library, sql, userId }) =>
      Effect.gen(function*() {
        yield* browserSync(lists, userId)
        yield* library.update(userId, (yield* itemId(sql, BROTHERHOOD)) as never, { status: null } as never)
        yield* sql`UPDATE list_connection SET connected_at = now() + interval '1 day' WHERE user_id::text = ${userId} AND service = 'mal'`
        writes = { mal: [], anilist: [] }
        yield* browserSync(lists, userId)
      }))
    expect(writes).toEqual({ mal: [], anilist: [`${BROTHERHOOD}=removed`] })
  })

  it("a title deleted on MAL comes off Magpie and AniList", async () => {
    const [rows, after] = await isolated(({ lists, sql, userId }) =>
      Effect.gen(function*() {
        yield* browserSync(lists, userId)
        // Death Note came from MAL, and the first sync wrote it to AniList.
        remote.mal.delete(DEATH_NOTE)
        writes = { mal: [], anilist: [] }
        yield* browserSync(lists, userId)
        return [yield* shelf(sql, userId), writes] as const
      }))
    expect(rows).toContain("Death Note:-:-:5")
    expect(after).toEqual({ mal: [], anilist: [`${DEATH_NOTE}=removed`] })
  })

  it("a title deleted on AniList comes off Magpie and MAL", async () => {
    const [rows, after] = await isolated(({ lists, sql, userId }) =>
      Effect.gen(function*() {
        yield* browserSync(lists, userId)
        remote.anilist.delete(BROTHERHOOD)
        writes = { mal: [], anilist: [] }
        yield* browserSync(lists, userId)
        return [yield* shelf(sql, userId), writes] as const
      }))
    expect(rows).toContain("Fullmetal Alchemist: Brotherhood:-:-:-")
    expect(after).toEqual({ mal: [`${BROTHERHOOD}=removed`], anilist: [] })
  })

  it("a Magpie edit after the list's last sync outranks a deletion there", async () => {
    const [rows, after] = await isolated(({ lists, library, sql, userId }) =>
      Effect.gen(function*() {
        yield* browserSync(lists, userId)
        remote.mal.delete(DEATH_NOTE)
        yield* library.update(userId, (yield* itemId(sql, DEATH_NOTE)) as never, { status: "finished" } as never)
        writes = { mal: [], anilist: [] }
        yield* browserSync(lists, userId)
        return [yield* shelf(sql, userId), writes] as const
      }))
    expect(rows).toContain("Death Note:finished:-:5")
    expect(after).toEqual({ mal: [`${DEATH_NOTE}=finished:-:5`], anilist: [`${DEATH_NOTE}=finished:-:5`] })
  })

  it("an AniList write that never landed is written again, not taken for a deletion", async () => {
    const [rows, after] = await isolated(({ lists, sql, userId }) =>
      Effect.gen(function*() {
        yield* browserSync(lists, userId, { dropWrites: true })
        writes = { mal: [], anilist: [] }
        yield* browserSync(lists, userId)
        return [yield* shelf(sql, userId), writes] as const
      }))
    expect(rows).toContain("Death Note:in_progress:-:5")
    expect(after).toEqual({ mal: [], anilist: [`${DEATH_NOTE}=in_progress:-:5`] })
  })
})
