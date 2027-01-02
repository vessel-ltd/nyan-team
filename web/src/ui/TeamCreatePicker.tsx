// ★★ The screen that makes a team: every PC's free sessions under its name, one choice for the approvals, one button
//    (2027-01-02 / user request / docs/TEAM.md §12.8). What is offered and what is sent: `ui/teamCreate.ts`.
import { useEffect, useState } from 'preact/hooks'
import { MAX_TEAM_MEMBERS, rowTitle } from '../../../shared/types.ts'
import { t } from '../../../shared/i18n.ts'
import { canRetry, pickedOn, tickKey, whyText, type TeamPc } from './teamCreate.ts'
import { approvalsChoices } from './teamPeer.ts'

export function TeamCreatePicker({
  pcs,
  leadTitle,
  busy,
  error,
  onRefresh,
  onCancel,
  onMake,
}: {
  pcs: TeamPc[]
  leadTitle: string
  busy: boolean
  /** Why the last try made no team (the ticks stay: press again) */
  error?: string
  /** Read one PC's list again now */
  onRefresh: (endpointId: string) => Promise<void>
  onCancel: () => void
  onMake: (picks: { pc: TeamPc; sessions: string[] }[], approvals: '3h' | '24h' | undefined) => void
}) {
  const [ticks, setTicks] = useState<ReadonlySet<string>>(new Set())
  // ★ Off by default: delegating is a choice the person makes here, every time
  const [approvals, setApprovals] = useState<'' | '3h' | '24h'>('')
  const [reading, setReading] = useState<ReadonlySet<string>>(new Set())
  const read = (pc: TeamPc): void => {
    const id = pc.endpointId
    setReading((r) => new Set([...r, id]))
    void Promise.allSettled(pc.entries.map((e) => onRefresh(e)))
      .then(() => setReading((r) => new Set([...r].filter((x) => x !== id))))
  }
  // ★ Every PC is read again when the screen opens (after that the list follows the PCs' own signals)
  useEffect(() => {
    for (const pc of pcs) read(pc)
  }, [])
  const picks = pickedOn(pcs, ticks)
  const count = picks.reduce((n, p) => n + p.sessions.length, 0)
  const full = count >= MAX_TEAM_MEMBERS
  const toggle = (key: string): void =>
    setTicks((now) => {
      const next = new Set(now)
      if (!next.delete(key)) next.add(key)
      return next
    })
  const heading = t('チームを作る', 'Make a team')
  // ⚠️ Not closed while making (closing looked like a cancel, but it went on)
  return (
    <div class="confirmwrap" role="dialog" aria-modal="true" aria-label={heading} onClick={busy ? undefined : onCancel}>
      <div class="confirmbox peerpick" onClick={(e) => e.stopPropagation()}>
        <h2 class="confirmtitle">{heading}</h2>
        <p class="confirmnote">
          {t(`「${leadTitle}」がリーダーになり、選んだセッションに仕事を頼めるようになります。${MAX_TEAM_MEMBERS} 件まで。`, `"${leadTitle}" becomes the lead and can give work to the sessions you pick (up to ${MAX_TEAM_MEMBERS}).`)}
        </p>
        {pcs.map((pc) => (
          <section key={pc.endpointId} class="teampc">
            <h3 class="teampcname">
              {pc.machine}
              {pc.here ? <span class="teampchere">{t('この PC', 'This PC')}</span> : null}
            </h3>
            {pc.why ? (
              <p class="teampcwhy">
                <span>{canRetry(pc.why) && reading.has(pc.endpointId) ? t('つないでいます…', 'Connecting…') : whyText(pc.why)}</span>
                {canRetry(pc.why) ? (
                  <button class="plain" disabled={busy || reading.has(pc.endpointId)} onClick={() => read(pc)}>
                    {t('もう一度', 'Try again')}
                  </button>
                ) : null}
              </p>
            ) : (
              <ul class="peerpicklist">
                {pc.sessions.map((s) => {
                  const key = tickKey(pc.endpointId, s.sessionId)
                  const on = ticks.has(key)
                  return (
                    <li key={key}>
                      <label>
                        <input type="checkbox" checked={on} disabled={busy || (full && !on)} onChange={() => toggle(key)} />
                        <span class={s.unsent ? 'peerpicktitle unsent' : 'peerpicktitle'}>{rowTitle(s) || s.sessionId.slice(0, 8)}</span>
                        <span class="peerpickmeta">
                          {s.tool === 'codex' ? 'Codex' : s.tool === 'agy' ? 'agy' : 'Claude'} · {s.account} · {s.project}
                        </span>
                      </label>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        ))}
        <p class="confirmnote">
          {t('開いたばかりの Claude と agy は、最初のメッセージを送ると出ます。', 'A Claude or agy session you just opened appears after its first message.')}
        </p>
        <fieldset class="peerpickappr" disabled={busy}>
          <legend>{t('メンバーの承認', 'The members’ approvals')}</legend>
          {approvalsChoices().map((c) => (
            <label key={c.value}>
              <input type="radio" name="teamappr" checked={approvals === c.value} onChange={() => setApprovals(c.value)} />
              <span>{c.label}</span>
            </label>
          ))}
        </fieldset>
        <div class="teamfoot">
          {error !== undefined && !busy ? (
            <p class="teamerror" role="alert">
              {t('チームを作れませんでした。', 'The team could not be made. ')}
              {error}
            </p>
          ) : null}
          {/* (ticks of a PC that dropped for a moment come back with it: there can be more than the limit then) */}
          {count > MAX_TEAM_MEMBERS ? <p class="teamerror">{t(`${MAX_TEAM_MEMBERS} 件までに減らしてください`, `Pick ${MAX_TEAM_MEMBERS} at most`)}</p> : null}
          <div class="confirmbtns">
            <button class="plain" disabled={busy} onClick={onCancel}>
              {t('やめる', 'Cancel')}
            </button>
            <button class="primary" disabled={busy || count === 0 || count > MAX_TEAM_MEMBERS} onClick={() => onMake(picks, approvals || undefined)}>
              {busy ? t('作っています…', 'Making…') : t(`${count} 件とチームを作る`, `Make a team with ${count}`)}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
