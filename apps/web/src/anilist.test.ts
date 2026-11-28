import { afterEach, describe, expect, it, vi } from "vitest"
import { searchAniList } from "./anilist"

const tooMany = (resetInSeconds: number) =>
  new Response(JSON.stringify({ errors: [{ message: "Too Many Requests.", status: 429 }] }), {
    status: 429,
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + resetInSeconds) }
  })
const ok = () => new Response(JSON.stringify({ data: { Page: { media: [] } } }), { status: 200 })

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("AniList requests", () => {
  it("wait out AniList's rate limit and try again", async () => {
    vi.useFakeTimers()
    const fetch = vi.fn().mockResolvedValueOnce(tooMany(20)).mockResolvedValueOnce(ok())
    vi.stubGlobal("fetch", fetch)
    const reply = searchAniList("bebop")
    await vi.advanceTimersByTimeAsync(19_000)
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await reply).toEqual({ data: { Page: { media: [] } } })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it("give up after three waits", async () => {
    vi.useFakeTimers()
    const fetch = vi.fn().mockImplementation(async () => tooMany(1))
    vi.stubGlobal("fetch", fetch)
    const reply = searchAniList("bebop")
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await reply).toBeUndefined()
    expect(fetch).toHaveBeenCalledTimes(4)
  })
})
