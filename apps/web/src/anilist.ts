import { ANILIST_PAGE, ANILIST_QUERIES, ANILIST_URL, type ListStatus, type ListSyncResult } from "@magpie/contract"
import { api } from "./api"

// AniList blocks requests from Magpie's server, so the browser talks to AniList and hands the server what it read.

const RATE_LIMIT_WAITS = 3
const MAX_WAIT_MS = 60_000

// AniList allows a few dozen requests a minute, and a first sync can send more. Its CORS headers expose the time the
// limit resets, not Retry-After.
const untilReset = (r: Response) => {
  const reset = Number(r.headers.get("x-ratelimit-reset")) * 1000
  return Number.isFinite(reset) && reset > 0 ? Math.min(Math.max(reset - Date.now(), 1000), MAX_WAIT_MS) : MAX_WAIT_MS
}

const gql = async (query: string, variables: Record<string, unknown>, token?: string): Promise<unknown> => {
  let r: Response
  for (let waits = 0;; waits++) {
    try {
      r = await fetch(ANILIST_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ query, variables })
      })
    } catch {
      throw new Error("Can't reach AniList. Check your connection and try again.")
    }
    if (r.status !== 429 || waits === RATE_LIMIT_WAITS) break
    await new Promise((done) => setTimeout(done, untilReset(r)))
  }
  return r.json().catch(() => {
    throw new Error(`AniList sent a reply Magpie can't read (HTTP ${r.status}).`)
  })
}

const errorOf = (reply: unknown) => (reply as { errors?: ReadonlyArray<{ message?: string }> } | null)?.errors?.[0]?.message

/** The one-off import: the server parses AniList's reply. */
export const importAniList = async (username: string) =>
  api.importHistory("anilist", JSON.stringify(await gql(ANILIST_QUERIES.userList, { u: username })), username)

/** AniList's search reply for "Search further", or undefined when AniList can't be reached; the server then searches the rest. */
export const searchAniList = (q: string): Promise<unknown> =>
  gql(ANILIST_QUERIES.search, { q }).then((r) => (errorOf(r) ? undefined : r), () => undefined)

const PENDING = "magpie:anilist-connect"

export const connectAniList = async () => {
  const { url } = await api.listConnect("anilist")
  const state = crypto.randomUUID()
  try {
    sessionStorage.setItem(PENDING, state)
  } catch {
    throw new Error("This browser won't let Magpie remember the sign-in. Allow site storage and try again.")
  }
  location.assign(`${url}&state=${state}`)
}

/** Finishes the implicit grant: AniList returned the token in the callback URL's fragment. */
export const finishAniList = async (accessToken: string, expiresIn: number | null, state: string | null) => {
  let expected: string | null = null
  try {
    expected = sessionStorage.getItem(PENDING)
    sessionStorage.removeItem(PENDING)
  } catch {
    // Treated as a sign-in that didn't start here.
  }
  if (expected === null || state !== expected) throw new Error("That AniList sign-in didn't start here. Connect AniList again.")
  const me = await gql(ANILIST_QUERIES.viewer, {}, accessToken)
  const name = (me as { data?: { Viewer?: { name?: string } } }).data?.Viewer?.name
  if (!name) throw new Error(errorOf(me) ?? "AniList didn't accept the sign-in. Connect AniList again.")
  await api.listSaveAniListToken(accessToken, name, expiresIn)
}

/**
 * One sync of Magpie, MAL and AniList. The server reads MAL itself; the browser reads AniList, looks up titles the
 * catalog lacks when asked, and sends the server's changes to AniList.
 */
export const syncLists = async (lists: ReadonlyArray<ListStatus>): Promise<ListSyncResult> => {
  const anilistOn = lists.some((l) => l.service === "anilist" && l.connected)
  const auth = anilistOn ? await api.listAniListToken() : null
  const anilist = auth ? await gql(ANILIST_QUERIES.myList, { u: auth.username }, auth.accessToken) : undefined
  if (anilist !== undefined && errorOf(anilist)) throw new Error(`AniList refused the request: ${errorOf(anilist)}`)

  let reply = await api.listSync({ anilist })
  if (reply._tag === "ListSyncNeedsMedia") {
    const media: Array<unknown> = []
    for (let i = 0; i < reply.mal.length; i += ANILIST_PAGE) {
      const page = await gql(ANILIST_QUERIES.byMal, { mal: reply.mal.slice(i, i + ANILIST_PAGE) })
      media.push(...((page as { data?: { Page?: { media?: ReadonlyArray<unknown> } } }).data?.Page?.media ?? []))
    }
    reply = await api.listSync({ anilist, media })
  }
  if (reply._tag !== "ListSyncDone") throw new Error("The sync didn't finish. Try again.")
  for (const mutation of reply.anilistWrites) {
    const r = await gql(mutation, {}, auth!.accessToken)
    if (errorOf(r)) throw new Error(`AniList didn't save a change: ${errorOf(r)}`)
  }
  return reply.result
}

const HOUR_MS = 3_600_000

/** AniList can't sync from the server's hourly job, so the app syncs when it opens, at most hourly. */
export const syncListsIfDue = async () => {
  const lists = await api.listStatus()
  const anilist = lists.find((l) => l.service === "anilist" && l.connected)
  if (!anilist || (anilist.syncedAt && Date.now() - new Date(anilist.syncedAt).getTime() < HOUR_MS)) return
  await syncLists(lists)
}
