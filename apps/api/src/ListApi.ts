import type { ListService, Status } from "@magpie/contract"
import { Config, Context, Data, Effect, Layer, Option, Redacted, Schema } from "effect"

export class ListError extends Data.TaggedError("ListError")<{ readonly message: string; readonly status?: number }> {}

/** A title on a list, in Magpie's terms. Ratings are stars (0.5 to 5), progress is episodes. */
export interface ListState {
  readonly status: Status | null
  readonly rating: number | null
  readonly progress: number | null
  readonly updatedAt: Date
}

export interface RemoteEntry {
  /** The service's own anime id. */
  readonly id: number
  /** The MAL id of an AniList entry, when AniList knows it. */
  readonly malId: number | null
  readonly state: ListState
}

export interface Tokens {
  readonly accessToken: string
  readonly refreshToken: string | null
  readonly expiresAt: Date | null
}

/** Requests spent in one run. A request past `limit` fails instead of being sent. */
export class Budget {
  spent = 0
  constructor(readonly limit: number) {}
  get left() {
    return this.limit - this.spent
  }
  readonly take: Effect.Effect<void, ListError> = Effect.suspend(() => {
    if (this.spent >= this.limit) return Effect.fail(new ListError({ message: "Stopped at the request budget for this run" }))
    this.spent++
    return Effect.void
  })
}

export interface ListClient {
  /** False when the service has no app configured: the integration is hidden rather than failing. */
  readonly configured: boolean
  authorizeUrl(state: string, verifier: string): string
  exchange(code: string, verifier: string, budget: Budget): Effect.Effect<Tokens, ListError>
  refresh(refreshToken: string, budget: Budget): Effect.Effect<Tokens, ListError>
  username(accessToken: string, budget: Budget): Effect.Effect<string, ListError>
  list(accessToken: string, budget: Budget): Effect.Effect<ReadonlyArray<RemoteEntry>, ListError>
  /** Writes entries in order until the budget runs out. Returns how many were written. */
  push(accessToken: string, entries: ReadonlyArray<{ readonly id: number; readonly state: ListState }>, budget: Budget): Effect.Effect<number, ListError>
}

export const stars = (score: number, scale: number) => (score > 0 ? Math.round((score / scale) * 10) / 2 : null)

const MAL_STATUS: Record<string, Status> = {
  watching: "in_progress", completed: "finished", on_hold: "in_progress", dropped: "dropped", plan_to_watch: "want"
}
const TO_MAL: Record<Status, string> = { want: "plan_to_watch", in_progress: "watching", finished: "completed", dropped: "dropped" }

const ANILIST_STATUS: Record<string, Status> = {
  CURRENT: "in_progress", PLANNING: "want", COMPLETED: "finished", DROPPED: "dropped", PAUSED: "in_progress", REPEATING: "finished"
}
const TO_ANILIST: Record<Status, string> = { want: "PLANNING", in_progress: "CURRENT", finished: "COMPLETED", dropped: "DROPPED" }

const MalPage = Schema.Struct({
  data: Schema.Array(Schema.Struct({
    node: Schema.Struct({ id: Schema.Number }),
    list_status: Schema.Struct({
      status: Schema.optional(Schema.String),
      score: Schema.Number,
      num_episodes_watched: Schema.Number,
      updated_at: Schema.String
    })
  })),
  paging: Schema.Struct({ next: Schema.optional(Schema.String) })
})

export const malEntries = (page: typeof MalPage.Type): Array<RemoteEntry> =>
  page.data.map((e) => ({
    id: e.node.id,
    malId: e.node.id,
    state: {
      status: MAL_STATUS[e.list_status.status ?? ""] ?? null,
      rating: stars(e.list_status.score, 10),
      progress: e.list_status.num_episodes_watched || null,
      updatedAt: new Date(e.list_status.updated_at)
    }
  }))

/** The form body for MAL's PATCH /anime/{id}/my_list_status. MAL scores are whole numbers out of 10. */
export const malBody = (state: ListState) =>
  new URLSearchParams({
    ...(state.status ? { status: TO_MAL[state.status] } : {}),
    score: String(Math.round((state.rating ?? 0) * 2)),
    num_watched_episodes: String(state.progress ?? 0)
  })

const AniListLists = Schema.Struct({
  data: Schema.Struct({
    MediaListCollection: Schema.NullOr(Schema.Struct({
      lists: Schema.Array(Schema.Struct({
        entries: Schema.Array(Schema.Struct({
          mediaId: Schema.Number,
          status: Schema.NullOr(Schema.String),
          score: Schema.Number,
          progress: Schema.NullOr(Schema.Number),
          updatedAt: Schema.NullOr(Schema.Number),
          media: Schema.Struct({ idMal: Schema.NullOr(Schema.Number) })
        }))
      }))
    }))
  })
})

export const aniListEntries = (res: typeof AniListLists.Type): Array<RemoteEntry> => {
  const seen = new Set<number>()
  // A title in a custom list appears again there; the first copy is the one in its status list.
  return (res.data.MediaListCollection?.lists ?? []).flatMap((l) => l.entries).flatMap((e) => {
    if (seen.has(e.mediaId)) return []
    seen.add(e.mediaId)
    return [{
      id: e.mediaId,
      malId: e.media.idMal,
      state: {
        status: ANILIST_STATUS[e.status ?? ""] ?? null,
        rating: stars(e.score, 100),
        progress: e.progress || null,
        updatedAt: new Date((e.updatedAt ?? 0) * 1000)
      }
    }]
  })
}

/** One request saving several entries, each under its own alias. AniList's raw scores are out of 100. */
export const aniListMutation = (entries: ReadonlyArray<{ readonly id: number; readonly state: ListState }>) =>
  `mutation { ${
    entries.map((e, i) =>
      `e${i}: SaveMediaListEntry(mediaId: ${e.id}${e.state.status ? `, status: ${TO_ANILIST[e.state.status]}` : ""}, scoreRaw: ${
        Math.round((e.state.rating ?? 0) * 20)
      }, progress: ${e.state.progress ?? 0}) { id }`
    ).join(" ")
  } }`

// MAL pages hold at most 1000 entries; AniList saves this many entries per request.
const MAL_PAGE = 1000
const ANILIST_BATCH = 25
const TIMEOUT_MS = 15_000

export class ListApi extends Context.Service<ListApi, {
  readonly mal: ListClient
  readonly anilist: ListClient
}>()("magpie/ListApi") {
  static readonly layer = Layer.effect(
    ListApi,
    Effect.gen(function*() {
      const origin = yield* Config.String("ORIGIN").pipe(Config.withDefault("http://localhost:5173"))
      const malId = Option.getOrElse(yield* Config.option(Config.String("MAL_CLIENT_ID")), () => "").trim()
      const aniListId = Option.getOrElse(yield* Config.option(Config.String("ANILIST_CLIENT_ID")), () => "").trim()
      const aniListSecret = Option.match(yield* Config.option(Config.Redacted("ANILIST_CLIENT_SECRET")), {
        onNone: () => "",
        onSome: (s) => Redacted.value(s).trim()
      })
      const redirect = (service: ListService) => `${origin}/${service}/callback`

      const request = (name: string, url: string, init: RequestInit, budget: Budget) =>
        budget.take.pipe(Effect.andThen(Effect.tryPromise({
          try: async () => {
            const r = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) })
            const text = await r.text()
            const body = text ? (JSON.parse(text) as unknown) : null
            const errors = (body as { errors?: ReadonlyArray<{ message?: string }> } | null)?.errors
            if (!r.ok || errors?.length) {
              throw new ListError({ message: `${name} ${r.status}: ${errors?.[0]?.message ?? new URL(url).pathname}`, status: r.status })
            }
            return body
          },
          catch: (e) => (e instanceof ListError ? e : new ListError({ message: `Could not reach ${name}: ${e instanceof Error ? e.message : String(e)}` }))
        })))

      const decode = <S extends Schema.Top>(name: string, schema: S) => (body: unknown) =>
        Schema.decodeUnknownEffect(schema)(body).pipe(Effect.mapError(() => new ListError({ message: `${name} sent an unexpected reply` }))) as Effect.Effect<
          S["Type"],
          ListError
        >

      const TokenReply = Schema.Struct({
        access_token: Schema.String,
        refresh_token: Schema.optional(Schema.String),
        expires_in: Schema.optional(Schema.Number)
      })
      const tokens = (t: typeof TokenReply.Type): Tokens => ({
        accessToken: t.access_token,
        refreshToken: t.refresh_token ?? null,
        expiresAt: t.expires_in ? new Date(Date.now() + t.expires_in * 1000) : null
      })

      const MAL_AUTH = "https://myanimelist.net/v1/oauth2"
      const MAL_API = "https://api.myanimelist.net/v2"
      const malToken = (body: Record<string, string>, budget: Budget) =>
        request("MAL", `${MAL_AUTH}/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ client_id: malId, ...body })
        }, budget).pipe(Effect.flatMap(decode("MAL", TokenReply)), Effect.map(tokens))
      const malAuth = (token: string) => ({ authorization: `Bearer ${token}` })

      const mal: ListClient = {
        configured: malId !== "",
        // MAL only supports the plain PKCE method, so the challenge is the verifier itself.
        authorizeUrl: (state, verifier) =>
          `${MAL_AUTH}/authorize?${new URLSearchParams({
            response_type: "code",
            client_id: malId,
            state,
            redirect_uri: redirect("mal"),
            code_challenge: verifier,
            code_challenge_method: "plain"
          })}`,
        exchange: (code, verifier, budget) =>
          malToken({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect("mal") }, budget),
        refresh: (refreshToken, budget) => malToken({ grant_type: "refresh_token", refresh_token: refreshToken }, budget),
        username: (token, budget) =>
          request("MAL", `${MAL_API}/users/@me`, { headers: malAuth(token) }, budget).pipe(
            Effect.flatMap(decode("MAL", Schema.Struct({ name: Schema.String }))),
            Effect.map((u) => u.name)
          ),
        list: (token, budget) =>
          Effect.gen(function*() {
            const entries: Array<RemoteEntry> = []
            let url: string | undefined = `${MAL_API}/users/@me/animelist?${new URLSearchParams({ fields: "list_status", limit: String(MAL_PAGE), nsfw: "true" })}`
            while (url) {
              const page: typeof MalPage.Type = yield* request("MAL", url, { headers: malAuth(token) }, budget).pipe(
                Effect.flatMap(decode("MAL", MalPage))
              )
              entries.push(...malEntries(page))
              url = page.paging.next
            }
            return entries
          }),
        push: (token, entries, budget) =>
          Effect.gen(function*() {
            let written = 0
            for (const e of entries) {
              if (budget.left <= 0) break
              yield* request("MAL", `${MAL_API}/anime/${e.id}/my_list_status`, {
                method: "PATCH",
                headers: { ...malAuth(token), "content-type": "application/x-www-form-urlencoded" },
                body: malBody(e.state)
              }, budget)
              written++
            }
            return written
          })
      }

      const ANILIST = "https://graphql.anilist.co"
      const graphql = (token: string, query: string, variables: Record<string, unknown>, budget: Budget) =>
        request("AniList", ANILIST, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ query, variables })
        }, budget)
      const Viewer = Schema.Struct({ data: Schema.Struct({ Viewer: Schema.Struct({ id: Schema.Number, name: Schema.String }) }) })
      const viewer = (token: string, budget: Budget) =>
        graphql(token, "query { Viewer { id name } }", {}, budget).pipe(Effect.flatMap(decode("AniList", Viewer)), Effect.map((r) => r.data.Viewer))

      const anilist: ListClient = {
        configured: aniListId !== "" && aniListSecret !== "",
        authorizeUrl: (state) =>
          `https://anilist.co/api/v2/oauth/authorize?${new URLSearchParams({
            client_id: aniListId,
            redirect_uri: redirect("anilist"),
            response_type: "code",
            state
          })}`,
        exchange: (code, _verifier, budget) =>
          request("AniList", "https://anilist.co/api/v2/oauth/token", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify({
              grant_type: "authorization_code",
              client_id: aniListId,
              client_secret: aniListSecret,
              redirect_uri: redirect("anilist"),
              code
            })
          }, budget).pipe(Effect.flatMap(decode("AniList", TokenReply)), Effect.map(tokens)),
        // AniList tokens last a year and can't be refreshed: the user connects again.
        refresh: () => Effect.fail(new ListError({ message: "AniList sign-in expired", status: 401 })),
        username: (token, budget) => viewer(token, budget).pipe(Effect.map((v) => v.name)),
        list: (token, budget) =>
          Effect.gen(function*() {
            const me = yield* viewer(token, budget)
            const body = yield* graphql(
              token,
              `query ($id: Int) { MediaListCollection(userId: $id, type: ANIME) { lists { entries {
                mediaId status score(format: POINT_100) progress updatedAt media { idMal } } } } }`,
              { id: me.id },
              budget
            )
            return aniListEntries(yield* decode("AniList", AniListLists)(body))
          }),
        push: (token, entries, budget) =>
          Effect.gen(function*() {
            let written = 0
            for (let i = 0; i < entries.length && budget.left > 0; i += ANILIST_BATCH) {
              const batch = entries.slice(i, i + ANILIST_BATCH)
              yield* graphql(token, aniListMutation(batch), {}, budget)
              written += batch.length
            }
            return written
          })
      }

      return ListApi.of({ mal, anilist })
    })
  )
}
