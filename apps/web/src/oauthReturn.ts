// Trakt, MAL and AniList redirect to /<provider>/callback after sign-in. Read the result once at startup and move to the
// Imports tab, which finishes the connection. Must run before App reads the tab from the URL.
const NAME = { trakt: "Trakt", mal: "MyAnimeList", anilist: "AniList" } as const
export type OAuthProvider = keyof typeof NAME

const match = location.pathname.match(/^\/(trakt|mal|anilist)\/callback$/)
const provider = (match?.[1] ?? null) as OAuthProvider | null
const params = provider ? new URLSearchParams(location.search) : null
if (params) history.replaceState(null, "", "/#/imports")

export type OAuthReturn =
  | { readonly provider: OAuthProvider; readonly code: string; readonly state: string }
  | { readonly provider: OAuthProvider; readonly error: string }

let pending: OAuthReturn | null = provider === null || params === null
  ? null
  : params.get("code") && params.get("state")
    ? { provider, code: params.get("code")!, state: params.get("state")! }
    : {
      provider,
      error: params.get("error") === "access_denied" ? `${NAME[provider]} sign-in was cancelled.` : `${NAME[provider]} didn't finish signing in. Try again.`
    }

export const takeOAuthReturn = () => {
  const p = pending
  pending = null
  return p
}
