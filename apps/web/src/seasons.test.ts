import { Season } from "@magpie/contract"
import { describe, expect, it } from "vitest"
import { lastWatched, seasonState, tapSeason, totalEpisodes } from "./seasons"

const show = [new Season({ number: 1, episodes: 7 }), new Season({ number: 2, episodes: 13 }), new Season({ number: 3, episodes: 13 })]

describe("seasons", () => {
  it("marking a season counts it and every earlier season as watched", () => {
    expect(tapSeason(show, 0, 1)).toBe(20)
    expect(tapSeason(show, 9, 2)).toBe(33)
  })

  it("unmarking a watched season drops it and every later season", () => {
    expect(tapSeason(show, 20, 1)).toBe(7)
    expect(tapSeason(show, 25, 0)).toBe(0)
  })

  it("reads each season's state from the episode count", () => {
    expect(show.map((_, i) => seasonState(show, 12, i))).toEqual(["watched", "partial", "unwatched"])
    expect(show.map((_, i) => seasonState(show, 20, i))).toEqual(["watched", "watched", "unwatched"])
  })

  it("places the last episode watched in its season", () => {
    expect([0, 7, 8, 33, 40].map((p) => lastWatched(show, p))).toEqual([
      null,
      { season: 1, episode: 7 },
      { season: 2, episode: 1 },
      { season: 3, episode: 13 },
      null
    ])
    expect(totalEpisodes(show)).toBe(33)
  })
})
