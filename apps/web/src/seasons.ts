import type { Season } from "@magpie/contract"

// Seasons are a prefix of the episode count: "watched through season 2" is the episodes of seasons 1 and 2.

const endOf = (seasons: ReadonlyArray<Season>, index: number) => seasons.slice(0, index + 1).reduce((n, s) => n + s.episodes, 0)

export type SeasonState = "watched" | "partial" | "unwatched"

export const seasonState = (seasons: ReadonlyArray<Season>, progress: number, index: number): SeasonState => {
  const end = endOf(seasons, index)
  return progress >= end ? "watched" : progress > end - seasons[index]!.episodes ? "partial" : "unwatched"
}

/** Episodes watched after tapping a season: marks it and every earlier one, or unmarks it and every later one. */
export const tapSeason = (seasons: ReadonlyArray<Season>, progress: number, index: number) => {
  const end = endOf(seasons, index)
  return progress >= end ? end - seasons[index]!.episodes : end
}

export const totalEpisodes = (seasons: ReadonlyArray<Season>) => endOf(seasons, seasons.length - 1)

/** The last episode watched, as a season and episode number. */
export const lastWatched = (seasons: ReadonlyArray<Season>, progress: number) => {
  let start = 0
  for (const s of seasons) {
    if (progress <= start + s.episodes) return progress > start ? { season: s.number, episode: progress - start } : null
    start += s.episodes
  }
  return null
}
