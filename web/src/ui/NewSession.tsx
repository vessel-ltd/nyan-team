// ★ Start a session from the phone: PC → tool → profile → folder → the first instruction (2026-12-30).
//   The decisions are in `ui/newSession.ts`; what may be started is decided on the PC.
import { useEffect, useState } from 'preact/hooks'
import type { StartAccount, StartOptions, StartTool } from '../../../shared/types.ts'
import { t } from '../../../shared/i18n.ts'
import { canLaunch, firstAccount, firstTool, folderLabel, launchAndWait, noFolderText, startNote, startTextProblem, startTools, toolName, type StartHost } from './newSession.ts'

export function NewSession({ hosts, onCancel, onStarted }: { hosts: StartHost[]; onCancel: () => void; onStarted: (host: StartHost, sessionId: string | undefined) => void }) {
  const [hostId, setHostId] = useState(hosts[0]?.endpointId)
  // ⚠️ Never another PC in place of the one picked (the choices below are that PC's)
  const host = hosts.find((h) => h.endpointId === hostId)
  const [tools, setTools] = useState<StartOptions['tools']>()
  const [tool, setTool] = useState<StartTool>()
  const [account, setAccount] = useState<string>()
  const [folder, setFolder] = useState<string>()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [launching, setLaunching] = useState(false)
  const [error, setError] = useState<string>()
  /** Goes up at every choice of a PC: with the PC alone, choosing the same one again cleared the lists and never asked for them */
  const [ask, setAsk] = useState(0)

  const pick = (a: StartAccount | undefined): void => {
    setAccount(a?.account)
    setFolder(a?.folders[0]?.id)
  }
  /** ⚠️ In the same step as the tool changes: a folder is one of that tool's */
  const pickTool = (c: StartOptions['tools'][number] | undefined): void => {
    setTool(c?.tool)
    pick(firstAccount(c?.accounts ?? []))
  }
  /** ⚠️ In the same step as the PC changes: what was picked on one PC must never go to another (codex review) */
  const pickHost = (id: string): void => {
    setAsk((n) => n + 1)
    setHostId(id)
    setTools(undefined)
    pickTool(undefined)
    setError(undefined)
  }
  useEffect(() => {
    let stale = false
    if (!host) return
    // Again here: the request this one replaces may have failed after `pickHost` cleared it (codex review)
    setError(undefined)
    host.transport.startOptions().then(
      (o) => {
        if (stale) return
        const list = startTools(o)
        setTools(list)
        pickTool(firstTool(list))
      },
      (e: unknown) => {
        if (!stale) setError(e instanceof Error ? e.message : String(e))
      },
    )
    return () => {
      stale = true
    }
    // ⚠️ By the PC only: the list refreshes every few seconds and must not reset what was picked
  }, [hostId, ask])

  const choice = tools?.find((x) => x.tool === tool)
  const accounts = choice?.accounts
  const chosen = accounts?.find((a) => a.account === account)
  const problem = startTextProblem(text, host?.features ?? [])
  const start = async (): Promise<void> => {
    if (!host || !tool || !account || !folder || busy) return
    setBusy(true)
    setError(undefined)
    try {
      const res = await host.transport.startSession({ tool, account, folder, text: text.trim() })
      onStarted(host, res.sessionId)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }
  /** ⚠️ The PC cannot be changed meanwhile (`launching`): the answer is this PC's */
  const launch = async (): Promise<void> => {
    if (!host || !tool || launching) return
    setLaunching(true)
    setError(undefined)
    try {
      const list = await launchAndWait(host.transport)
      setTools(list)
      pickTool(list.find((x) => x.tool === tool))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
    setLaunching(false)
  }
  const title = t('新しいセッション', 'New session')
  return (
    // ⚠️ A tap outside closes it only while nothing is written (and not while starting: it would go on unseen)
    <div class="confirmwrap" role="dialog" aria-modal="true" aria-label={title} onClick={busy || text.trim() !== '' ? undefined : onCancel}>
      <div class="confirmbox newsession" onClick={(e) => e.stopPropagation()}>
        <h2 class="confirmtitle">{title}</h2>
        {hosts.length > 1 || !host ? (
          <label>
            <span>PC</span>
            <select value={hostId} disabled={busy || launching} onChange={(e) => pickHost(e.currentTarget.value)}>
              {!host ? <option value={hostId}>{t('（いま繋がっていません）', '(not connected now)')}</option> : null}
              {hosts.map((h) => (
                <option key={h.endpointId} value={h.endpointId}>
                  {h.machine}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {tools && tools.length > 1 ? (
          <label>
            <span>{t('ツール', 'Tool')}</span>
            <select value={tool} disabled={busy || launching} onChange={(e) => pickTool(tools.find((x) => x.tool === e.currentTarget.value))}>
              {tools.map((x) => (
                <option key={x.tool} value={x.tool}>
                  {toolName(x.tool)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {tools === undefined && !error ? <p class="confirmnote">{t('読み込み中…', 'Loading…')}</p> : null}
        {canLaunch(choice, host?.features ?? []) ? (
          <>
            <p class="confirmnote">{t('この PC の Codex は止まっています。ここから起動できます（10秒ほど）。', 'Codex is not running on this PC. You can start it from here (about 10 seconds).')}</p>
            <button class="plain wide" disabled={launching} onClick={() => void launch()}>
              {launching ? t('Codex を起動しています…', 'Starting Codex…') : t('Codex を起動する', 'Start Codex')}
            </button>
          </>
        ) : choice?.accounts.length === 0 ? (
          <p class="confirmnote">{noFolderText(choice)}</p>
        ) : null}
        {accounts && chosen ? (
          <>
            <label>
              <span>{t('アカウント', 'Profile')}</span>
              <select value={account} disabled={busy} onChange={(e) => pick(accounts.find((a) => a.account === e.currentTarget.value))}>
                {accounts.map((a) => (
                  <option key={a.account} value={a.account}>
                    {a.login ? `${a.account}（${a.login}）` : a.account}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{t('フォルダ', 'Folder')}</span>
              <select value={folder} disabled={busy} onChange={(e) => setFolder(e.currentTarget.value)}>
                {chosen.folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {folderLabel(f)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{t('最初の指示', 'First instruction')}</span>
              <textarea rows={4} value={text} disabled={busy} onInput={(e) => setText(e.currentTarget.value)} />
            </label>
          </>
        ) : null}
        {problem ? <p class="notice warn">{problem}</p> : null}
        {error ? (
          <p class="notice bad" role="alert">
            {error}
          </p>
        ) : null}
        <p class="confirmnote">
          {startNote(tool)}
        </p>
        <div class="confirmbtns">
          <button class="plain" disabled={busy} onClick={onCancel}>
            {t('やめる', 'Cancel')}
          </button>
          <button class="primary" disabled={busy || !host || !folder || problem !== undefined} onClick={() => void start()}>
            {busy ? t('始めています…', 'Starting…') : t('始める', 'Start')}
          </button>
        </div>
      </div>
    </div>
  )
}
