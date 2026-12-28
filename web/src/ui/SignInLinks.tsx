import { useState } from 'preact/hooks'
import type { SignInLink } from '../../../shared/types.ts'
import { t } from '../../../shared/i18n.ts'
import { safeHref } from './markdown-parse.ts'
import { endsThisSignIn, linkHost, looksLikeCallback } from './signInLink.ts'

type Result = { ok: boolean; reason?: string }

/**
 * ★★ An MCP sign-in that Claude Code waits for, done on the phone (2026-12-28 / `agent/src/claude/signInLink.ts`).
 * ⚠️ The pasted address carries a code: kept only in this box, never saved.
 */
export function SignInLinks({ items, onSubmit }: { items: (SignInLink & { endpointId: string })[]; onSubmit: (item: SignInLink & { endpointId: string }, url: string) => Promise<Result> }) {
  return (
    <>
      {items.map((s) => (
        <SignInCard key={s.key} item={s} onSubmit={(url) => onSubmit(s, url)} />
      ))}
    </>
  )
}

function SignInCard({ item, onSubmit }: { item: SignInLink; onSubmit: (url: string) => Promise<Result> }) {
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const href = safeHref(item.url)
  if (!href) return null
  const send = async (): Promise<void> => {
    // ⚠️ Not sent: it carries a code, and this may not be the PC it is for
    if (!endsThisSignIn(item.url, url)) {
      setError(t('このサインインの URL ではありません。別の PC や別の MCP サーバーのものではないか確かめてください', 'This is not the address of this sign-in. Check that it is not of another PC or another MCP server.'))
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const r = await onSubmit(url.trim())
      // (it went through: the card goes away with the next list)
      if (!r.ok) setError(r.reason ?? t('渡せませんでした', 'It could not be handed over'))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section class="group perms inthread signin">
      <h2>{t('サインインを待っています', 'Waiting for you to sign in')}</h2>
      <div class="signinbody">
        <p>{t(`MCP サーバー「${item.server}」`, `MCP server “${item.server}”`)}</p>
        <ol class="signinsteps">
          <li>
            <a href={href} target="_blank" rel="noopener noreferrer">
              {t('サインインのページを開く', 'Open the sign-in page')}
            </a>
            <span class="signinhost">{linkHost(item.url)}</span>
          </li>
          <li>
            {t(
              'サインインすると、最後に「ページを開けません」と出ます（これで正常です）。そのページの URL を全部コピーします',
              'After you sign in, the last page cannot open (that is expected). Copy its whole address',
            )}
          </li>
          <li>
            {t('ここに貼って渡します', 'Paste it here')}
            <input
              type="url"
              value={url}
              placeholder="http://localhost:…/callback?…"
              autocomplete="off"
              autocapitalize="off"
              spellcheck={false}
              onInput={(e) => setUrl(e.currentTarget.value)}
              aria-label={t('最後のページの URL', 'Address of the last page')}
            />
          </li>
        </ol>
        {error ? <p class="notice warn">{error}</p> : null}
        <div class="permbtns">
          <button type="button" class="permok" disabled={busy || !looksLikeCallback(url)} onClick={() => void send()}>
            {t('PC に渡す', 'Hand it to the PC')}
          </button>
        </div>
        <p class="signinpc">{t('PC のブラウザでサインインしても進みます。', 'Signing in with the browser on the PC works too.')}</p>
      </div>
    </section>
  )
}
