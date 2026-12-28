// ★ The checks behind the sign-in card (`SignInLinks.tsx`). ⚠️ The agent decides (`agent/src/claude/signInLink.ts`); here
//   they keep an address that is not of this sign-in (another PC's, another server's) from being sent at all.

/** Whether this could be the address of the page that did not open */
export function looksLikeCallback(text: string): boolean {
  return /^http:\/\/(localhost|127\.0\.0\.1):\d+\/callback\?\S+$/.test(text.trim())
}

/** Where the link goes, shown beside it (a person should see whose page it is before signing in) */
export function linkHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

/** Whether the pasted address is the end of the sign-in that `link` started (the same port and `state`) */
export function endsThisSignIn(link: string, pasted: string): boolean {
  try {
    const want = new URL(link).searchParams
    const got = new URL(pasted.trim())
    return got.port === new URL(want.get('redirect_uri') ?? '').port && got.searchParams.get('state') === want.get('state')
  } catch {
    return false
  }
}
