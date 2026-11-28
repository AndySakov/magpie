import { PgClient } from "@effect/sql-pg"
import type { ListService, UserId } from "@magpie/contract"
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
let enriched: Array<{ anilist: ReadonlyArray<number>; mal: ReadonlyArray<number> }>

const describeState = (s: ListState) => `${s.status}:${s.rating ?? "-"}:${s.progress ?? "-"}`

const fakeClient = (service: ListService): ListClient => ({
  configured: true,
  authorizeUrl: (state) => `https://example.test/${service}?state=${state}`,
  exchange: (_code, _verifier, budget: Budget) =>
    budget.take.pipe(Effect.as({ accessToken: "t1", refreshToken: "r1", expiresAt: new Date(Date.now() + 30 * 86_400_000) })),
  refresh: (_token, budget: Budget) => budget.take.pipe(Effect.as({ accessToken: "t2", refreshToken: "r2", expiresAt: null })),
  username: (_token, budget: Budget) => budget.take.pipe(Effect.as("tester")),
  list: (_token, budget: Budget) => budget.take.pipe(Effect.andThen(Effect.sync(() => [...remote[service].values()]))),
  push: (_token, entries, budget: Budget) =>
    Effect.gen(function*() {
      let written = 0
      for (const e of entries) {
        if (budget.left <= 0) break
        yield* budget.take
        const malId = remote[service].get(e.id)?.malId ?? (service === "mal" ? e.id : null)
        remote[service].set(e.id, { id: e.id, malId, state: { ...e.state, updatedAt: new Date() } })
        writes[service].push(`${e.id}=${describeState(e.state)}`)
        written++
      }
      return written
    })
})

const fakeEnrich = Layer.effect(
  Enrich,
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    return Enrich.of({
      search: () => Effect.succeed([]),
      anime: (ids) =>
        Effect.gen(function*() {
          enriched.push(ids)
          if (!ids.anilist.includes(NEW_ANILIST)) return 0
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
  Layer.provide(Layer.succeed(ListApi, ListApi.of({ mal: fakeClient("mal"), anilist: fakeClient("anilist") }))),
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
  })

  it("first sync brings Magpie and both lists to the same titles, adding what the catalog lacks", async () => {
    const [result, rows] = await isolated(({ lists, library, sql, userId }) =>
      Effect.gen(function*() {
        yield* library.applyAll(userId, [{
          itemId: (yield* itemId(sql, BEBOP)) as never,
          change: { status: "finished", rating: 4.5 },
          origin: { source: "test", sourceEventId: "bebop", occurredAt: at("2024-03-01T00:00:00Z") }
        }])
        return [yield* lists.sync(userId), yield* shelf(sql, userId)] as const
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
    expect(enriched).toEqual([{ anilist: [NEW_ANILIST], mal: [UNKNOWN_MAL] }])
  })

  it("a second sync with nothing changed writes nothing and doesn't look up unmatched titles again", async () => {
    const second = await isolated(({ lists, userId }) =>
      Effect.gen(function*() {
        yield* lists.sync(userId)
        writes = { mal: [], anilist: [] }
        enriched = []
        return yield* lists.sync(userId)
      }))
    expect({ ...second }).toEqual({ pulled: 0, pushed: 0, added: 0, unmatched: 1, pending: 0 })
    expect(writes).toEqual({ mal: [], anilist: [] })
    expect(enriched).toEqual([])
  })

  it("the newest edit wins and reaches the other list, even when it moves a title back", async () => {
    const rows = await isolated(({ lists, sql, userId }) =>
      Effect.gen(function*() {
        yield* lists.sync(userId)
        writes = { mal: [], anilist: [] }
        // A rewatch on MAL: finished in Magpie, watching again with a lower episode count.
        remote.mal.set(NEW_MAL, entry(NEW_MAL, "in_progress", 4, 2, new Date(Date.now() + 60_000).toISOString()))
        yield* lists.sync(userId)
        return yield* shelf(sql, userId)
      }))
    expect(rows).toContain("Sync Test Show:in_progress:4:2")
    expect(writes).toEqual({ mal: [], anilist: [`${NEW_ANILIST}=in_progress:4:2`] })
  })

  it("an edit in Magpie after the sync goes out to both lists", async () => {
    await isolated(({ lists, library, sql, userId }) =>
      Effect.gen(function*() {
        yield* lists.sync(userId)
        writes = { mal: [], anilist: [] }
        yield* library.update(userId, (yield* itemId(sql, BROTHERHOOD)) as never, { status: "in_progress", progress: 3 } as never)
        yield* lists.sync(userId)
      }))
    expect(writes).toEqual({ mal: [`${BROTHERHOOD}=in_progress:-:3`], anilist: [`${BROTHERHOOD}=in_progress:-:3`] })
  })
})
