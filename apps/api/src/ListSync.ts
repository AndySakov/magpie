import {
  type ItemId,
  ListFailed,
  type ListService,
  ListStatus,
  ListSyncDone,
  ListSyncNeedsMedia,
  type ListSyncReply,
  ListSyncResult,
  type Status,
  type UserId
} from "@magpie/contract"
import { Context, Effect, Layer, Result, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { Enrich } from "./Enrich.ts"
import { AniListLists, aniListEntries, aniListWrites, Budget, ListApi, type ListError, type ListState, type RemoteEntry } from "./ListApi.ts"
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
// MAL titles the browser is asked to look up on AniList in one sync, a page of 50 per request.
const MAX_LOOKUP = 500

/** What the browser read from AniList. Null when the server syncs on its own (the cron), which leaves AniList out. */
export interface AniListInput {
  readonly anilist?: unknown
  readonly media?: ReadonlyArray<unknown> | undefined
}

/** Each entry's raw media object, which the catalog stores when it lacks the title. */
const rawMedia = (reply: unknown): Map<number, unknown> => {
  const out = new Map<number, unknown>()
  const lists = (reply as { data?: { MediaListCollection?: { lists?: ReadonlyArray<{ entries?: ReadonlyArray<{ mediaId?: unknown; media?: unknown }> }> } } })
    ?.data?.MediaListCollection?.lists ?? []
  for (const l of lists) {
    for (const e of l.entries ?? []) {
      if (typeof e.mediaId === "number" && (e.media as { id?: unknown } | null)?.id === e.mediaId) out.set(e.mediaId, e.media)
    }
  }
  return out
}

const same = (a: ListState, b: ListState) =>
  a.status === b.status && (a.rating ?? 0) === (b.rating ?? 0) && (a.progress ?? 0) === (b.progress ?? 0)

export interface Plan {
  readonly pull: { readonly from: ListService; readonly state: ListState } | null
  readonly push: ReadonlyArray<ListService>
  /** Lists to delete the title from. */
  readonly remove: ReadonlyArray<ListService>
  readonly state: ListState | null
}

/**
 * Three-way merge for one title. The most recently edited copy wins, Magpie on a tie. Magpie takes it when it came from a
 * list, and every linked list that differs gets it written. Only titles with a status are written anywhere.
 *
 * A state without a status is a removal: from Magpie, dated when it happened, or from a list, dated at the list's last
 * sync. When it wins, Magpie drops the title and it is deleted from the lists that have it, as long as each was connected
 * at the time: removing a title never reaches back to a list that was connected later.
 *
 * A list's copy that matches Magpie's is a mirror of it, dated by Magpie's edit rather than by when it was written to the
 * list. Otherwise a copy Magpie wrote after a list's last sync would outrank a removal from that list.
 */
export const reconcile = (
  local: ListState | null,
  remotes: Partial<Record<ListService, ListState>>,
  linked: ReadonlyArray<ListService>,
  connectedAt: Partial<Record<ListService, Date>> = {}
): Plan => {
  let winner: { readonly from: ListService | "magpie"; readonly state: ListState } | null = local ? { from: "magpie", state: local } : null
  let winnerAt = local?.updatedAt.getTime() ?? -Infinity
  for (const s of SERVICES) {
    const r = remotes[s]
    if (!r) continue
    const editedAt = local && same(r, local) ? local.updatedAt.getTime() : r.updatedAt.getTime()
    if (!winner || editedAt > winnerAt) {
      winner = { from: s, state: r }
      winnerAt = editedAt
    }
  }
  if (!winner) return { pull: null, push: [], remove: [], state: null }
  if (winner.state.status === null) {
    const removedAt = winner.state.updatedAt.getTime()
    const from = winner.from
    const remove = linked.filter((s) =>
      s !== from && remotes[s] && remotes[s]!.status !== null && connectedAt[s] !== undefined && connectedAt[s]!.getTime() <= removedAt
    )
    const pull = from !== "magpie" && local !== null && local.status !== null ? { from, state: winner.state } : null
    return { pull, push: [], remove, state: null }
  }
  const w = winner.state
  const from = winner.from
  return {
    pull: from !== "magpie" && (!local || !same(local, w)) ? { from, state: w } : null,
    push: linked.filter((s) => s !== from && (!remotes[s] || !same(remotes[s]!, w))),
    remove: [],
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
  readonly connected_at: Date
  readonly synced_at: Date | null
  /** The list's anime ids at its last sync, so a title gone since then reads as removed there. */
  readonly held: ReadonlyArray<number>
}

export class ListSync extends Context.Service<ListSync, {
  status(userId: UserId): Effect.Effect<ReadonlyArray<ListStatus>>
  connect(userId: UserId, service: ListService): Effect.Effect<{ readonly url: string }, ListFailed>
  /** Finishes MAL sign-in. */
  callback(userId: UserId, service: ListService, code: string, state: string): Effect.Effect<void, ListFailed>
  saveAniListToken(userId: UserId, accessToken: string, username: string, expiresIn: number | null): Effect.Effect<void>
  aniListToken(userId: UserId): Effect.Effect<{ readonly accessToken: string; readonly username: string }, ListFailed>
  /** Syncs Magpie with MAL and, given what the browser read from AniList, with AniList. */
  sync(userId: UserId, input: AniListInput): Effect.Effect<ListSyncReply, ListFailed>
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
        return { url: service === "anilist" ? api.anilist.authorizeUrl() : api.mal.authorizeUrl(state, verifier) }
      })

      // Single-use refresh tokens: the row lock stops the cron and a manual sync from both spending the same one.
      const malToken = Effect.fn(function*(userId: UserId, budget: Budget) {
        const service = "mal"
        return yield* sql.withTransaction(Effect.gen(function*() {
          const [c] = yield* sql<{ access_token: string; refresh_token: string | null; expires_at: Date | null }>`
            SELECT access_token, refresh_token, expires_at FROM list_connection
            WHERE user_id::text = ${userId} AND service = ${service} FOR UPDATE`.pipe(Effect.orDie)
          if (!c) return yield* new ListFailed({ message: `Connect ${NAME[service]} first.` })
          if (c.expires_at === null || new Date(c.expires_at).getTime() - Date.now() > REFRESH_MARGIN_MS) return c.access_token
          if (c.refresh_token === null) return yield* new ListFailed({ message: `${NAME[service]} sign-in expired. Connect ${NAME[service]} again.` })
          const fresh = yield* api.mal.refresh(c.refresh_token, budget).pipe(Effect.mapError(failed(service)))
          yield* sql`UPDATE list_connection SET access_token = ${fresh.accessToken}, refresh_token = ${fresh.refreshToken}, expires_at = ${fresh.expiresAt}
                     WHERE user_id::text = ${userId} AND service = 'mal'`.pipe(Effect.orDie)
          return fresh.accessToken
        })).pipe(Effect.catchTag("SqlError", Effect.die))
      })

      const syncMetered = Effect.fn("ListSync.sync")(function*(userId: UserId, budget: Budget, input: AniListInput | null) {
        const done = (result: ListSyncResult, anilistWrites: ReadonlyArray<string> = []) => new ListSyncDone({ result, anilistWrites })
        const connections = (yield* sql<Connection>`
          SELECT service, access_token, refresh_token, expires_at, skipped, connected_at, synced_at, held FROM list_connection
          WHERE user_id::text = ${userId}`.pipe(Effect.orDie))
          .filter((c) => api[c.service].configured && (c.service === "mal" || input?.anilist !== undefined))
        if (connections.length === 0) return done(new ListSyncResult({ pulled: 0, pushed: 0, added: 0, unmatched: 0, pending: 0 }))

        const lists: Partial<Record<ListService, { readonly token: string | null; readonly entries: ReadonlyArray<RemoteEntry> }>> = {}
        let aniListMedia = new Map<number, unknown>()
        for (const c of connections) {
          if (c.service === "mal") {
            const token = yield* malToken(userId, budget)
            lists.mal = { token, entries: yield* api.mal.list(token, budget).pipe(Effect.mapError(failed("mal"))) }
          } else {
            const reply = yield* Schema.decodeUnknownEffect(AniListLists)(input!.anilist).pipe(
              Effect.mapError(() => new ListFailed({ message: "AniList sent a list Magpie can't read. Try again." }))
            )
            lists.anilist = { token: null, entries: aniListEntries(reply) }
            aniListMedia = rawMedia(input!.anilist)
          }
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

        // Titles a list has and the catalog doesn't. AniList entries carry their media; MAL ids the browser looks up on AniList.
        let found = yield* lookup()
        const missing = remoteEntries.filter(({ service, entry }) => itemOf(found, service, entry) === undefined && !skipped.has(`${service}:${entry.id}`))
        const missingMal = missing.filter((m) => m.service === "mal").map((m) => m.entry.id).slice(0, MAX_LOOKUP)
        if (input !== null && input.media === undefined && missingMal.length > 0) return new ListSyncNeedsMedia({ mal: missingMal })
        // The browser's media goes into the shared catalog, so only titles this sync is missing are taken.
        const asked = new Set<unknown>(missingMal)
        const media = [
          ...missing.filter((m) => m.service === "anilist").flatMap((m) => (aniListMedia.has(m.entry.id) ? [aniListMedia.get(m.entry.id)] : [])),
          ...(input?.media ?? []).filter((m) => asked.has((m as { idMal?: unknown } | null)?.idMal)).slice(0, MAX_LOOKUP)
        ]
        const added = media.length === 0 ? 0 : yield* enrich.persistAniList(media)
        if (added > 0) found = yield* lookup()
        const unmatched = remoteEntries.filter(({ service, entry }) => itemOf(found, service, entry) === undefined)
        // A title is skipped from now on only once AniList has been asked about it.
        const lookedUp = new Set(input?.media !== undefined ? missingMal : [])
        const newlySkipped = unmatched
          .filter(({ service, entry }) => service === "anilist" || lookedUp.has(entry.id))
          .map(({ service, entry }) => `${service}:${entry.id}`)
          .filter((k) => !skipped.has(k))

        const remote = new Map<number, Partial<Record<ListService, RemoteEntry>>>()
        for (const { service, entry } of remoteEntries) {
          const itemId = itemOf(found, service, entry)
          if (itemId === undefined) continue
          const slot = remote.get(itemId) ?? {}
          const prev = slot[service]
          if (!prev || entry.state.updatedAt > prev.state.updatedAt) slot[service] = entry
          remote.set(itemId, slot)
        }

        // A title the list had at its last sync and no longer has was removed there, at some point since that sync.
        const gone = connections.flatMap((c) => {
          if (c.synced_at === null) return []
          const now = new Set(lists[c.service]!.entries.map((e) => e.id))
          return c.held.filter((id) => !now.has(id)).map((id) => ({ service: c.service, id, at: new Date(c.synced_at!) }))
        })
        const goneItems = yield* byExternal(gone.map((g) => ({ source: g.service, id: String(g.id) })))
        for (const g of gone) {
          const itemId = goneItems.get(`${g.service}:${g.id}`)
          if (itemId === undefined) continue
          const slot = remote.get(itemId) ?? {}
          slot[g.service] ??= { id: g.id, malId: null, state: { status: null, rating: null, progress: null, updatedAt: g.at } }
          remote.set(itemId, slot)
        }

        // Titles with a status, and titles removed from Magpie, dated by the removal. A title without a status that was
        // never removed (swiped in the deck) has nothing to say to the lists.
        const local = yield* sql<{ item_id: number; status: Status | null; rating: number | null; progress: number | null; updated_at: Date }>`
          SELECT ui.item_id::int AS item_id, ui.status::text AS status, ui.rating, ui.progress,
                 CASE WHEN ui.status IS NULL THEN r.occurred_at ELSE ui.updated_at END AS updated_at
          FROM user_item ui JOIN item i ON i.id = ui.item_id
          LEFT JOIN LATERAL (
            SELECT e.status, e.occurred_at FROM event e
            WHERE e.user_id = ui.user_id AND e.item_id = ui.item_id AND e.kind = 'status'
            ORDER BY e.occurred_at DESC LIMIT 1
          ) r ON ui.status IS NULL
          WHERE ui.user_id::text = ${userId} AND i.category = 'anime'
            AND (ui.status IS NOT NULL OR (r.occurred_at IS NOT NULL AND r.status IS NULL))`.pipe(Effect.orDie)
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
        const removals: Record<ListService, Array<RemoteEntry>> = { mal: [], anilist: [] }
        const connectedAt = Object.fromEntries(connections.map((c) => [c.service, new Date(c.connected_at)])) as Partial<Record<ListService, Date>>
        for (const itemId of itemIds) {
          const slot = remote.get(itemId) ?? {}
          const own = serviceIds.get(itemId) ?? {}
          const remoteStates: Partial<Record<ListService, ListState>> = {}
          for (const s of SERVICES) if (slot[s]) remoteStates[s] = slot[s]!.state
          const plan = reconcile(localById.get(itemId) ?? null, remoteStates, connected.filter((s) => own[s] !== undefined || slot[s]), connectedAt)
          if (plan.pull) {
            const e = slot[plan.pull.from]!
            const s = plan.pull.state
            pulls.push({
              itemId: itemId as ItemId,
              change: s.status === null ? { status: null } : { status: s.status, rating: s.rating, progress: s.progress },
              origin: {
                source: plan.pull.from,
                sourceEventId: `${plan.pull.from}:${e.id}:${plan.pull.state.updatedAt.getTime()}`,
                occurredAt: plan.pull.state.updatedAt,
                exact: true
              }
            })
          }
          for (const s of plan.push) pushes[s].push({ id: slot[s]?.id ?? own[s]!, state: plan.state! })
          for (const s of plan.remove) removals[s].push(slot[s]!)
        }

        const pulled = pulls.length === 0 ? 0 : yield* library.applyAll(userId, pulls).pipe(Effect.orDie)
        let pushed = 0
        let pending = 0
        let pushedMal = 0
        let removedMal = 0
        if (lists.mal) {
          pushedMal = yield* api.mal.push(lists.mal.token!, pushes.mal, budget).pipe(Effect.mapError(failed("mal")))
          removedMal = yield* api.mal.remove(lists.mal.token!, removals.mal.map((e) => e.id), budget).pipe(Effect.mapError(failed("mal")))
          pushed += pushedMal + removedMal
          pending += pushes.mal.length - pushedMal + removals.mal.length - removedMal
        }
        // The browser sends these; a write that doesn't land shows up as a difference in the next sync.
        const aniListRemovals = removals.anilist.flatMap((e) => (e.entryId === undefined ? [] : [e.entryId]))
        const writes = lists.anilist ? aniListWrites(pushes.anilist, aniListRemovals) : []
        if (lists.anilist) pushed += pushes.anilist.length + aniListRemovals.length

        // What each list holds now, as read, plus MAL's confirmed writes. AniList's writes count only once a sync reads them,
        // so one that never lands isn't taken for a removal.
        const malWritten = new Set(pushes.mal.slice(0, pushedMal).map((p) => p.id))
        const malRemoved = new Set(removals.mal.slice(0, removedMal).map((e) => e.id))
        const syncedAt = new Date()
        for (const c of connections) {
          const mine = newlySkipped.filter((k) => k.startsWith(`${c.service}:`))
          const read = lists[c.service]!.entries.map((e) => e.id)
          const held = c.service === "mal" ? [...new Set([...read, ...malWritten])].filter((id) => !malRemoved.has(id)) : read
          yield* sql`UPDATE list_connection SET synced_at = ${syncedAt}, checked_at = now(), skipped = skipped || ${mine}::text[], held = ${held}::int[]
                     WHERE user_id::text = ${userId} AND service = ${c.service}`.pipe(Effect.orDie)
        }
        return done(new ListSyncResult({ pulled, pushed, added, unmatched: unmatched.length, pending }), writes)
      })

      const sync = (userId: UserId, input: AniListInput) => syncMetered(userId, new Budget(REQUEST_BUDGET), input)

      const callback = Effect.fn("ListSync.callback")(function*(userId: UserId, service: ListService, code: string, state: string) {
        if (service !== "mal") return yield* new ListFailed({ message: "AniList signs in in the browser. Try connecting again." })
        yield* requireConfigured(service)
        const [pending] = yield* sql<{ verifier: string }>`
          DELETE FROM list_oauth
          WHERE user_id::text = ${userId} AND service = ${service} AND state = ${state} AND created_at > now() - ${OAUTH_TTL}::interval
          RETURNING verifier`.pipe(Effect.orDie)
        if (!pending) return yield* new ListFailed({ message: `That ${NAME[service]} sign-in expired or was already used. Try connecting again.` })
        const budget = new Budget(REQUEST_BUDGET)
        const tokens = yield* api.mal.exchange(code, pending.verifier, budget).pipe(Effect.mapError(failed(service)))
        const username = yield* api.mal.username(tokens.accessToken, budget).pipe(Effect.orElseSucceed(() => null))
        yield* sql`
          INSERT INTO list_connection (user_id, service, username, access_token, refresh_token, expires_at)
          VALUES (${userId}::uuid, ${service}, ${username}, ${tokens.accessToken}, ${tokens.refreshToken}, ${tokens.expiresAt})
          ON CONFLICT (user_id, service) DO UPDATE SET username = EXCLUDED.username, access_token = EXCLUDED.access_token,
            refresh_token = EXCLUDED.refresh_token, expires_at = EXCLUDED.expires_at, skipped = '{}', held = '{}'`.pipe(Effect.orDie)
      })

      const saveAniListToken = Effect.fn("ListSync.saveAniListToken")(function*(userId: UserId, accessToken: string, username: string, expiresIn: number | null) {
        const expiresAt = expiresIn === null ? null : new Date(Date.now() + expiresIn * 1000)
        yield* sql`
          INSERT INTO list_connection (user_id, service, username, access_token, refresh_token, expires_at)
          VALUES (${userId}::uuid, 'anilist', ${username}, ${accessToken}, NULL, ${expiresAt})
          ON CONFLICT (user_id, service) DO UPDATE SET username = EXCLUDED.username, access_token = EXCLUDED.access_token,
            refresh_token = NULL, expires_at = EXCLUDED.expires_at, skipped = '{}', held = '{}'`.pipe(Effect.orDie)
      })

      const aniListToken = Effect.fn("ListSync.aniListToken")(function*(userId: UserId) {
        const [c] = yield* sql<{ access_token: string; username: string | null; expires_at: Date | null }>`
          SELECT access_token, username, expires_at FROM list_connection WHERE user_id::text = ${userId} AND service = 'anilist'`.pipe(Effect.orDie)
        if (!c) return yield* new ListFailed({ message: "Connect AniList first." })
        if (c.expires_at !== null && new Date(c.expires_at).getTime() < Date.now()) {
          return yield* new ListFailed({ message: "AniList sign-in expired. Connect AniList again." })
        }
        return { accessToken: c.access_token, username: c.username ?? "" }
      })

      const disconnect = Effect.fn("ListSync.disconnect")(function*(userId: UserId, service: ListService) {
        yield* sql`DELETE FROM list_connection WHERE user_id::text = ${userId} AND service = ${service}`.pipe(Effect.orDie)
      })

      const syncDue = Effect.fn("ListSync.syncDue")(function*(budget: number) {
        const due = yield* sql<{ user_id: string }>`
          SELECT user_id::text FROM list_connection WHERE service = 'mal' GROUP BY user_id ORDER BY min(checked_at) NULLS FIRST`.pipe(Effect.orDie)
        const meter = new Budget(budget)
        let users = 0
        for (const { user_id } of due) {
          if (meter.left < PER_USER_RESERVE) break
          const userId = user_id as UserId
          yield* sql`UPDATE list_connection SET checked_at = now() WHERE user_id::text = ${userId}`.pipe(Effect.orDie)
          const r = yield* Effect.result(syncMetered(userId, meter, null))
          if (Result.isFailure(r)) yield* Effect.logWarning(`list sync failed for ${userId}: ${r.failure.message}`)
          else users++
        }
        return { users, requests: meter.spent }
      })

      return ListSync.of({ status, connect, callback, saveAniListToken, aniListToken, sync, disconnect, syncDue })
    })
  )
}
