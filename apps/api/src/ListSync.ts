import { type ItemId, ListFailed, type ListService, ListStatus, ListSyncResult, type Status, type UserId } from "@magpie/contract"
import { Context, Effect, Layer, Result } from "effect"
import { SqlClient } from "effect/sql"
import { ANILIST_PAGE, Enrich } from "./Enrich.ts"
import { Budget, ListApi, type ListError, type ListState, type RemoteEntry, type Tokens } from "./ListApi.ts"
import { type Entry, Library } from "./Library.ts"

export const SERVICES: ReadonlyArray<ListService> = ["anilist", "mal"]
const NAME: Record<ListService, string> = { mal: "MyAnimeList", anilist: "AniList" }
// MAL access tokens last about a month; refresh a day early because the cron only checks hourly.
const REFRESH_MARGIN_MS = 86_400_000
const OAUTH_TTL = "15 minutes"
// Workers allow 50 subrequests per request. Leave a few for everything else.
const REQUEST_BUDGET = 45
// What a usual sync needs: a token check and one list read per service, plus a few writes.
const PER_USER_RESERVE = 8

const same = (a: ListState, b: ListState) =>
  a.status === b.status && (a.rating ?? 0) === (b.rating ?? 0) && (a.progress ?? 0) === (b.progress ?? 0)

export interface Plan {
  readonly pull: { readonly from: ListService; readonly state: ListState } | null
  readonly push: ReadonlyArray<ListService>
  readonly state: ListState | null
}

/**
 * Three-way merge for one title. The most recently edited copy wins, Magpie on a tie. Magpie takes it when it came from a
 * list, and every linked list that differs gets it written. Only titles with a status are written anywhere.
 */
export const reconcile = (
  local: ListState | null,
  remotes: Partial<Record<ListService, ListState>>,
  linked: ReadonlyArray<ListService>
): Plan => {
  let winner: { readonly from: ListService | "magpie"; readonly state: ListState } | null = local ? { from: "magpie", state: local } : null
  for (const s of SERVICES) {
    const r = remotes[s]
    if (r && (!winner || r.updatedAt.getTime() > winner.state.updatedAt.getTime())) winner = { from: s, state: r }
  }
  if (!winner || winner.state.status === null) return { pull: null, push: [], state: null }
  const w = winner.state
  const from = winner.from
  return {
    pull: from !== "magpie" && (!local || !same(local, w)) ? { from, state: w } : null,
    push: linked.filter((s) => s !== from && (!remotes[s] || !same(remotes[s]!, w))),
    state: w
  }
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(48)))

const failed = (service: ListService) => (e: ListError) =>
  new ListFailed({
    message: e.status === 401 || e.status === 403 ? `${NAME[service]} refused the connection. Connect ${NAME[service]} again.` : e.message
  })

interface Connection {
  readonly service: ListService
  readonly access_token: string
  readonly refresh_token: string | null
  readonly expires_at: Date | null
  readonly skipped: ReadonlyArray<string>
}

export class ListSync extends Context.Service<ListSync, {
  status(userId: UserId): Effect.Effect<ReadonlyArray<ListStatus>>
  connect(userId: UserId, service: ListService): Effect.Effect<{ readonly url: string }, ListFailed>
  callback(userId: UserId, service: ListService, code: string, state: string): Effect.Effect<ListSyncResult, ListFailed>
  /** Syncs Magpie with every list the user connected. */
  sync(userId: UserId): Effect.Effect<ListSyncResult, ListFailed>
  disconnect(userId: UserId, service: ListService): Effect.Effect<void>
  /** Cron: syncs connected users, least recently checked first, within `budget` requests. */
  syncDue(budget: number): Effect.Effect<{ readonly users: number; readonly requests: number }>
}>()("magpie/ListSync") {
  static readonly layer = Layer.effect(
    ListSync,
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const api = yield* ListApi
      const library = yield* Library
      const enrich = yield* Enrich

      const requireConfigured = (service: ListService) =>
        api[service].configured
          ? Effect.void
          : Effect.fail(new ListFailed({ message: `${NAME[service]} isn't set up on this Magpie. Ask whoever runs it to add a ${NAME[service]} app.` }))

      const status = Effect.fn("ListSync.status")(function*(userId: UserId) {
        const rows = yield* sql<{ service: ListService; username: string | null; synced_at: Date | null }>`
          SELECT service, username, synced_at FROM list_connection WHERE user_id::text = ${userId}`.pipe(Effect.orDie)
        return SERVICES.map((service) => {
          const c = rows.find((r) => r.service === service)
          return new ListStatus({
            service,
            configured: api[service].configured,
            connected: c !== undefined,
            username: c?.username ?? null,
            syncedAt: c?.synced_at ? new Date(c.synced_at).toISOString() : null
          })
        })
      })

      const connect = Effect.fn("ListSync.connect")(function*(userId: UserId, service: ListService) {
        yield* requireConfigured(service)
        const state = randomToken()
        const verifier = randomToken()
        yield* sql`
          INSERT INTO list_oauth (user_id, service, state, verifier) VALUES (${userId}::uuid, ${service}, ${state}, ${verifier})
          ON CONFLICT (user_id, service) DO UPDATE SET state = EXCLUDED.state, verifier = EXCLUDED.verifier, created_at = now()`.pipe(Effect.orDie)
        return { url: api[service].authorizeUrl(state, verifier) }
      })

      const save = (userId: UserId, service: ListService, t: Tokens) =>
        sql`UPDATE list_connection SET access_token = ${t.accessToken}, refresh_token = ${t.refreshToken}, expires_at = ${t.expiresAt}
            WHERE user_id::text = ${userId} AND service = ${service}`.pipe(Effect.orDie)

      // Single-use refresh tokens: the row lock stops the cron and a manual sync from both spending the same one.
      const accessToken = Effect.fn(function*(userId: UserId, service: ListService, budget: Budget) {
        return yield* sql.withTransaction(Effect.gen(function*() {
          const [c] = yield* sql<{ access_token: string; refresh_token: string | null; expires_at: Date | null }>`
            SELECT access_token, refresh_token, expires_at FROM list_connection
            WHERE user_id::text = ${userId} AND service = ${service} FOR UPDATE`.pipe(Effect.orDie)
          if (!c) return yield* new ListFailed({ message: `Connect ${NAME[service]} first.` })
          if (c.expires_at === null || new Date(c.expires_at).getTime() - Date.now() > REFRESH_MARGIN_MS) return c.access_token
          if (c.refresh_token === null) return yield* new ListFailed({ message: `${NAME[service]} sign-in expired. Connect ${NAME[service]} again.` })
          const fresh = yield* api[service].refresh(c.refresh_token, budget).pipe(Effect.mapError(failed(service)))
          yield* save(userId, service, fresh)
          return fresh.accessToken
        })).pipe(Effect.catchTag("SqlError", Effect.die))
      })

      const syncMetered = Effect.fn("ListSync.sync")(function*(userId: UserId, budget: Budget) {
        const connections = (yield* sql<Connection>`
          SELECT service, access_token, refresh_token, expires_at, skipped FROM list_connection
          WHERE user_id::text = ${userId}`.pipe(Effect.orDie)).filter((c) => api[c.service].configured)
        if (connections.length === 0) return new ListSyncResult({ pulled: 0, pushed: 0, added: 0, unmatched: 0, pending: 0 })

        const lists: Partial<Record<ListService, { readonly token: string; readonly entries: ReadonlyArray<RemoteEntry> }>> = {}
        for (const c of connections) {
          const token = yield* accessToken(userId, c.service, budget)
          const entries = yield* api[c.service].list(token, budget).pipe(Effect.mapError(failed(c.service)))
          lists[c.service] = { token, entries }
        }
        const connected = connections.map((c) => c.service)
        const skipped = new Set(connections.flatMap((c) => c.skipped))

        const byExternal = (pairs: ReadonlyArray<{ source: ListService; id: string }>) =>
          pairs.length === 0 ? Effect.succeed(new Map<string, number>()) : sql<{ source: string; external_id: string; item_id: number }>`
            SELECT e.source, e.external_id, e.item_id::int AS item_id
            FROM jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) AS x(source text, id text)
            JOIN item_external_id e ON e.source = x.source AND e.external_id = x.id`.pipe(
            Effect.map((rows) => new Map(rows.map((r) => [`${r.source}:${r.external_id}`, r.item_id]))),
            Effect.orDie
          )
        const keysOf = (service: ListService, e: RemoteEntry) => [
          { source: service, id: String(e.id) },
          ...(service === "anilist" && e.malId !== null ? [{ source: "mal" as const, id: String(e.malId) }] : [])
        ]
        const remoteEntries = SERVICES.flatMap((s) => (lists[s]?.entries ?? []).map((e) => ({ service: s, entry: e })))
        const lookup = () => byExternal(remoteEntries.flatMap(({ service, entry }) => keysOf(service, entry)))
        const itemOf = (found: Map<string, number>, service: ListService, e: RemoteEntry) =>
          keysOf(service, e).map((k) => found.get(`${k.source}:${k.id}`)).find((id) => id !== undefined)

        // Titles a list has and the catalog doesn't: look them up on AniList, one request per page of ids.
        let found = yield* lookup()
        const missing = remoteEntries.filter(({ service, entry }) => itemOf(found, service, entry) === undefined && !skipped.has(`${service}:${entry.id}`))
        let added = 0
        const missingAniList = missing.filter((m) => m.service === "anilist").map((m) => m.entry.id)
        const missingMal = missing.filter((m) => m.service === "mal").map((m) => m.entry.id)
        for (let i = 0; i < Math.max(missingAniList.length, missingMal.length) && budget.left > 0; i += ANILIST_PAGE) {
          yield* budget.take.pipe(Effect.orDie)
          added += yield* enrich.anime({ anilist: missingAniList.slice(i, i + ANILIST_PAGE), mal: missingMal.slice(i, i + ANILIST_PAGE) })
        }
        if (missing.length > 0) found = yield* lookup()
        const unmatched = remoteEntries.filter(({ service, entry }) => itemOf(found, service, entry) === undefined)
        const newlySkipped = unmatched.map(({ service, entry }) => `${service}:${entry.id}`).filter((k) => !skipped.has(k))

        const remote = new Map<number, Partial<Record<ListService, RemoteEntry>>>()
        for (const { service, entry } of remoteEntries) {
          const itemId = itemOf(found, service, entry)
          if (itemId === undefined) continue
          const slot = remote.get(itemId) ?? {}
          const prev = slot[service]
          if (!prev || entry.state.updatedAt > prev.state.updatedAt) slot[service] = entry
          remote.set(itemId, slot)
        }

        const local = yield* sql<{ item_id: number; status: Status; rating: number | null; progress: number | null; updated_at: Date }>`
          SELECT ui.item_id::int AS item_id, ui.status::text AS status, ui.rating, ui.progress, ui.updated_at
          FROM user_item ui JOIN item i ON i.id = ui.item_id
          WHERE ui.user_id::text = ${userId} AND i.category = 'anime' AND ui.status IS NOT NULL`.pipe(Effect.orDie)
        const localById = new Map(local.map((l) => [l.item_id, {
          status: l.status, rating: l.rating, progress: l.progress, updatedAt: new Date(l.updated_at)
        } satisfies ListState]))
        const itemIds = [...new Set([...localById.keys(), ...remote.keys()])]
        const ids = itemIds.length === 0 ? [] : yield* sql<{ item_id: number; source: ListService; external_id: string }>`
          SELECT item_id::int AS item_id, source, external_id FROM item_external_id
          WHERE item_id = ANY(${itemIds}::bigint[]) AND source IN ('anilist', 'mal')`.pipe(Effect.orDie)
        const serviceIds = new Map<number, Partial<Record<ListService, number>>>()
        for (const r of ids) {
          const slot = serviceIds.get(r.item_id) ?? {}
          slot[r.source] ??= Number(r.external_id)
          serviceIds.set(r.item_id, slot)
        }

        const pulls: Array<Entry> = []
        const pushes: Record<ListService, Array<{ id: number; state: ListState }>> = { mal: [], anilist: [] }
        for (const itemId of itemIds) {
          const slot = remote.get(itemId) ?? {}
          const own = serviceIds.get(itemId) ?? {}
          const remoteStates: Partial<Record<ListService, ListState>> = {}
          for (const s of SERVICES) if (slot[s]) remoteStates[s] = slot[s]!.state
          const plan = reconcile(localById.get(itemId) ?? null, remoteStates, connected.filter((s) => own[s] !== undefined || slot[s]))
          if (plan.pull) {
            const e = slot[plan.pull.from]!
            pulls.push({
              itemId: itemId as ItemId,
              change: { status: plan.pull.state.status, rating: plan.pull.state.rating, progress: plan.pull.state.progress },
              origin: {
                source: plan.pull.from,
                sourceEventId: `${plan.pull.from}:${e.id}:${plan.pull.state.updatedAt.getTime()}`,
                occurredAt: plan.pull.state.updatedAt,
                exact: true
              }
            })
          }
          for (const s of plan.push) pushes[s].push({ id: slot[s]?.id ?? own[s]!, state: plan.state! })
        }

        const pulled = pulls.length === 0 ? 0 : yield* library.applyAll(userId, pulls).pipe(Effect.orDie)
        let pushed = 0
        let pending = 0
        for (const s of connected) {
          const written = yield* api[s].push(lists[s]!.token, pushes[s], budget).pipe(Effect.mapError(failed(s)))
          pushed += written
          pending += pushes[s].length - written
        }

        for (const c of connections) {
          const mine = newlySkipped.filter((k) => k.startsWith(`${c.service}:`))
          yield* sql`UPDATE list_connection SET synced_at = now(), checked_at = now(), skipped = skipped || ${mine}::text[]
                     WHERE user_id::text = ${userId} AND service = ${c.service}`.pipe(Effect.orDie)
        }
        return new ListSyncResult({ pulled, pushed, added, unmatched: unmatched.length, pending })
      })

      const sync = (userId: UserId) => syncMetered(userId, new Budget(REQUEST_BUDGET))

      const callback = Effect.fn("ListSync.callback")(function*(userId: UserId, service: ListService, code: string, state: string) {
        yield* requireConfigured(service)
        const [pending] = yield* sql<{ verifier: string }>`
          DELETE FROM list_oauth
          WHERE user_id::text = ${userId} AND service = ${service} AND state = ${state} AND created_at > now() - ${OAUTH_TTL}::interval
          RETURNING verifier`.pipe(Effect.orDie)
        if (!pending) return yield* new ListFailed({ message: `That ${NAME[service]} sign-in expired or was already used. Try connecting again.` })
        const budget = new Budget(REQUEST_BUDGET)
        const tokens = yield* api[service].exchange(code, pending.verifier, budget).pipe(Effect.mapError(failed(service)))
        const username = yield* api[service].username(tokens.accessToken, budget).pipe(Effect.orElseSucceed(() => null))
        yield* sql`
          INSERT INTO list_connection (user_id, service, username, access_token, refresh_token, expires_at)
          VALUES (${userId}::uuid, ${service}, ${username}, ${tokens.accessToken}, ${tokens.refreshToken}, ${tokens.expiresAt})
          ON CONFLICT (user_id, service) DO UPDATE SET username = EXCLUDED.username, access_token = EXCLUDED.access_token,
            refresh_token = EXCLUDED.refresh_token, expires_at = EXCLUDED.expires_at, skipped = '{}'`.pipe(Effect.orDie)
        return yield* syncMetered(userId, budget)
      })

      const disconnect = Effect.fn("ListSync.disconnect")(function*(userId: UserId, service: ListService) {
        yield* sql`DELETE FROM list_connection WHERE user_id::text = ${userId} AND service = ${service}`.pipe(Effect.orDie)
      })

      const syncDue = Effect.fn("ListSync.syncDue")(function*(budget: number) {
        const due = yield* sql<{ user_id: string }>`
          SELECT user_id::text FROM list_connection GROUP BY user_id ORDER BY min(checked_at) NULLS FIRST`.pipe(Effect.orDie)
        const meter = new Budget(budget)
        let users = 0
        for (const { user_id } of due) {
          if (meter.left < PER_USER_RESERVE) break
          const userId = user_id as UserId
          yield* sql`UPDATE list_connection SET checked_at = now() WHERE user_id::text = ${userId}`.pipe(Effect.orDie)
          const r = yield* Effect.result(syncMetered(userId, meter))
          if (Result.isFailure(r)) yield* Effect.logWarning(`list sync failed for ${userId}: ${r.failure.message}`)
          else users++
        }
        return { users, requests: meter.spent }
      })

      return ListSync.of({ status, connect, callback, sync, disconnect, syncDue })
    })
  )
}
