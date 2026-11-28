// Trakt, MAL and AniList redirect to /<provider>/callback after sign-in. Read the result once at startup and move to the
// Imports tab, which finishes the connection. Must run before App reads the tab from the URL.
const NAME = { trakt: "Trakt", mal: "MyAnimeList", anilist: "AniList" } as const
export type OAuthProvider = keyof typeof NAME

const match = location.pathname.match(/^\/(trakt|mal|anilist)\/callback$/)
const provider = (match?.[1] ?? null) as OAuthProvider | null
const params = provider ? new URLSearchParams(location.search) : null
// AniList's implicit grant puts the token in the fragment instead of a code in the query.
const fragment = provider === "anilist" ? new URLSearchParams(location.hash.slice(1)) : null
if (params) history.replaceState(null, "", "/#/imports")

export type OAuthReturn =
  | { readonly provider: OAuthProvider; readonly code: string; readonly state: string }
  | { readonly provider: "anilist"; readonly token: string; readonly expiresIn: number | null; readonly state: string | null }
  | { readonly provider: OAuthProvider; readonly error: string }

const expiresIn = Number(fragment?.get("expires_in"))
let pending: OAuthReturn | null = provider === null || params === null
  ? null
  : fragment?.get("access_token")
  ? {
    provider: "anilist",
    token: fragment.get("access_token")!,
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : null,
    state: fragment.get("state")
  }
  : params.get("code") && params.get("state")
    ? { provider, code: params.get("code")!, state: params.get("state")! }
    : {
      provider,
      error: (params.get("error") ?? fragment?.get("error")) === "access_denied" ? `${NAME[provider]} sign-in was cancelled.` : `${NAME[provider]} didn't finish signing in. Try again.`
    }

export const takeOAuthReturn = () => {
  const p = pending
  pending = null
  return p
}
