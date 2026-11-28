import { describe, expect, it } from "vitest"
import { aniListEntries, aniListMutation, type ListState, malBody, malEntries } from "../src/ListApi.ts"
import { reconcile } from "../src/ListSync.ts"

const at = (iso: string) => new Date(iso)
const state = (status: ListState["status"], rating: number | null, progress: number | null, iso: string): ListState => ({
  status,
  rating,
  progress,
  updatedAt: at(iso)
})

describe("reconcile", () => {
  const old = state("in_progress", null, 3, "2024-01-01T00:00:00Z")
  const newer = state("finished", 4.5, 12, "2024-02-01T00:00:00Z")

  it("takes a newer list edit into Magpie and copies it to the other list", () => {
    expect(reconcile(old, { mal: newer, anilist: old }, ["mal", "anilist"])).toEqual({
      pull: { from: "mal", state: newer },
      push: ["anilist"],
      remove: [],
      state: newer
    })
  })

  it("writes a newer Magpie edit to every list that differs", () => {
    expect(reconcile(newer, { mal: old }, ["mal", "anilist"])).toEqual({ pull: null, push: ["mal", "anilist"], remove: [], state: newer })
  })

  it("adds a title only a list has, and writes it to the other list", () => {
    expect(reconcile(null, { anilist: newer }, ["anilist", "mal"])).toEqual({ pull: { from: "anilist", state: newer }, push: ["mal"], remove: [], state: newer })
  })

  it("does nothing when every copy already agrees, whichever is newest", () => {
    const sameLater = { ...newer, updatedAt: at("2024-03-01T00:00:00Z") }
    expect(reconcile(newer, { mal: sameLater, anilist: newer }, ["mal", "anilist"])).toEqual({ pull: null, push: [], remove: [], state: newer })
  })

  it("keeps Magpie's copy on a tie", () => {
    const other = { ...old, updatedAt: newer.updatedAt }
    expect(reconcile(newer, { mal: other }, ["mal"])).toEqual({ pull: null, push: ["mal"], remove: [], state: newer })
  })

  it("treats no rating and no progress as zero", () => {
    expect(reconcile(state("want", null, null, "2024-02-01T00:00:00Z"), { mal: state("want", null, 0, "2024-01-01T00:00:00Z") }, ["mal"]).push)
      .toEqual([])
  })

  it("never writes to a list the title isn't linked to", () => {
    expect(reconcile(newer, {}, []).push).toEqual([])
  })

  it("deletes a title removed in Magpie from the lists that were connected when it was removed", () => {
    const removed = state(null, null, null, "2024-03-01T00:00:00Z")
    const connected = { mal: at("2024-01-01T00:00:00Z"), anilist: at("2024-04-01T00:00:00Z") }
    expect(reconcile(removed, { mal: newer, anilist: newer }, ["mal", "anilist"], connected))
      .toEqual({ pull: null, push: [], remove: ["mal"], state: null })
  })

  it("takes a removal from one list into Magpie and the other list", () => {
    const gone = state(null, null, null, "2024-03-01T00:00:00Z")
    // Magpie wrote this copy to AniList after MAL's last sync: it mirrors Magpie, so the removal still outranks it.
    const mirror = { ...newer, updatedAt: at("2024-03-02T00:00:00Z") }
    expect(reconcile(newer, { mal: gone, anilist: mirror }, ["mal", "anilist"], { mal: at("2024-01-01T00:00:00Z"), anilist: at("2024-01-01T00:00:00Z") }))
      .toEqual({ pull: { from: "mal", state: gone }, push: [], remove: ["anilist"], state: null })
  })

  it("keeps a title edited since the list it was removed from last synced", () => {
    const gone = state(null, null, null, "2024-01-15T00:00:00Z")
    expect(reconcile(newer, { mal: gone }, ["mal"], { mal: at("2024-01-01T00:00:00Z") }))
      .toEqual({ pull: null, push: ["mal"], remove: [], state: newer })
  })

  it("lets a list edit made after a removal bring the title back", () => {
    const removed = state(null, null, null, "2024-01-15T00:00:00Z")
    expect(reconcile(removed, { mal: newer }, ["mal", "anilist"], { mal: at("2024-01-01T00:00:00Z") }))
      .toEqual({ pull: { from: "mal", state: newer }, push: ["anilist"], remove: [], state: newer })
  })
})

describe("MAL", () => {
  it("reads list entries in Magpie's terms", () => {
    expect(malEntries({
      data: [
        { node: { id: 1 }, list_status: { status: "on_hold", score: 7, num_episodes_watched: 5, updated_at: "2024-05-01T10:00:00+00:00" } },
        { node: { id: 5114 }, list_status: { status: "plan_to_watch", score: 0, num_episodes_watched: 0, updated_at: "2024-05-02T10:00:00+00:00" } }
      ],
      paging: {}
    })).toEqual([
      { id: 1, malId: 1, state: { status: "in_progress", rating: 3.5, progress: 5, updatedAt: at("2024-05-01T10:00:00Z") } },
      { id: 5114, malId: 5114, state: { status: "want", rating: null, progress: null, updatedAt: at("2024-05-02T10:00:00Z") } }
    ])
  })

  it("writes whole-number scores out of 10", () => {
    expect(malBody(state("finished", 4.5, 26, "2024-01-01T00:00:00Z")).toString()).toBe("status=completed&score=9&num_watched_episodes=26")
    expect(malBody(state("want", null, null, "2024-01-01T00:00:00Z")).toString()).toBe("status=plan_to_watch&score=0&num_watched_episodes=0")
  })
})

describe("AniList", () => {
  it("reads list entries once each, with their MAL ids", () => {
    const entry = { mediaId: 1535, status: "COMPLETED", score: 85, progress: 37, updatedAt: 1714557600, media: { idMal: 1535 } }
    expect(aniListEntries({
      data: {
        MediaListCollection: {
          lists: [
            { entries: [entry, { mediaId: 99, status: "PLANNING", score: 0, progress: 0, updatedAt: null, media: { idMal: null } }] },
            { entries: [entry] }
          ]
        }
      }
    })).toEqual([
      { id: 1535, malId: 1535, state: { status: "finished", rating: 4.5, progress: 37, updatedAt: new Date(1714557600 * 1000) } },
      { id: 99, malId: null, state: { status: "want", rating: null, progress: null, updatedAt: new Date(0) } }
    ])
  })

  it("saves several entries in one mutation with raw scores out of 100", () => {
    expect(aniListMutation([
      { id: 1, state: state("finished", 4.5, 26, "2024-01-01T00:00:00Z") },
      { id: 1535, state: state("in_progress", null, null, "2024-01-01T00:00:00Z") }
    ])).toBe(
      "mutation { e0: SaveMediaListEntry(mediaId: 1, status: COMPLETED, scoreRaw: 90, progress: 26) { id } "
        + "e1: SaveMediaListEntry(mediaId: 1535, status: CURRENT, scoreRaw: 0, progress: 0) { id } }"
    )
  })
})
