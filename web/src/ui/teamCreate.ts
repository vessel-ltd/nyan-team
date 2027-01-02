// ★★ Make a team on one screen of the phone: sessions on this PC, on others, or both (2027-01-02 / user request /
//    docs/TEAM.md §12.8 / Vikunja #14). The decisions are here; `ui/TeamCreatePicker.tsx` shows them.
//
//   1. every other PC with a pick: `peerInvite` — "let the lead's PC reach these sessions of yours, for this team"
//   2. the lead's PC: `teamCreate` — "this session leads these (here) and these (there)": it makes the team only when
//      every other PC took its members in, or not at all
//   ⚠️ If either fails, the invites are cancelled (they would expire by themselves in 3 minutes anyway).
// ★ The list is what the phone's session list holds (each PC's agent): kept fresh by the same events, so a session that
//   starts while the screen is open appears in it.

import { MAX_TEAM_MEMBERS, type AgentFeature, type SessionSummary } from '../../../shared/types.ts'
import { t } from '../../../shared/i18n.ts'
import type { PeerPc, Transport } from '../transport/index.ts'
import { newTeamId, peerPcOf } from './teamPeer.ts'

type Invites = Pick<Transport, 'peerInvite' | 'peerInviteCancel'>

/** Why nothing can be picked on a PC now */
export type TeamPcWhy =
  /** Nothing answered (off, asleep, no network) */
  | 'offline'
  /** It answered, but its list could not be read */
  | 'error'
  | 'loading'
  /** The lead's PC uses no relay: it cannot reach another PC */
  | 'here-no-relay'
  /** That PC uses no relay, or its agent is too old */
  | 'no-relay'
  | 'none'

export interface TeamPc {
  /** ★ Of the first entry when the PC is saved twice, whichever answers: the ticks hang on it */
  endpointId: string
  /** Every saved entry of this PC (read again together) */
  entries: string[]
  machine: string
  /** ★ The PC of the session that will lead */
  here: boolean
  sessions: SessionSummary[]
  why?: TeamPcWhy
  /** Another PC as the lead's PC will know it, and the way to ask it (absent: cannot be picked from) */
  link?: { pc: PeerPc; transport: Invites }
}

/** What the list holds about one PC */
export interface TeamPcInput {
  endpointId: string
  label: string
  machine?: string
  relay?: { url: string; agentPublicKey: string }
  features?: readonly AgentFeature[]
  sessions: readonly SessionSummary[]
  /** The last read failed (⚠️ its rows may be old: not offered) */
  error?: string
  offline?: boolean
  transport: Invites
}

/**
 * ★ The sessions that can be members: running, in no team, not the lead itself — and ones nyan can reach (an agy it can
 *   type into, as in the PC's table; a session two profiles show at once is none: which one was meant cannot be told).
 */
export function pickable(sessions: readonly SessionSummary[], leadId?: string): SessionSummary[] {
  const live = sessions.filter((s) => s.live)
  const times = new Map<string, number>()
  for (const s of live) times.set(s.sessionId, (times.get(s.sessionId) ?? 0) + 1)
  return live.filter((s) => s.sessionId !== leadId && !s.team && times.get(s.sessionId) === 1 && (s.tool !== 'agy' || (s.sendRoute === 'keys' && !s.agyShared)))
}

/** ★ Every PC the phone knows, the lead's first, each with what can be picked on it or why nothing can */
export function teamPcs(hereId: string, leadId: string, all: readonly TeamPcInput[]): TeamPc[] {
  const here = all.find((e) => e.endpointId === hereId)
  if (!here) return []
  const mine = peerPcOf({ ...here, machine: here.machine ?? '' })
  const why = (e: TeamPcInput, sessions: readonly SessionSummary[]): TeamPcWhy | undefined =>
    e.error !== undefined ? (e.offline ? 'offline' : 'error') : e.machine === undefined ? 'loading' : sessions.length === 0 ? 'none' : undefined
  const first = pickable(here.sessions, leadId)
  const w = why(here, first)
  const out: TeamPc[] = [{ endpointId: here.endpointId, entries: [here.endpointId], machine: here.machine ?? here.label, here: true, sessions: w ? [] : first, ...(w ? { why: w } : {}) }]
  for (const e of all) {
    if (e.endpointId === hereId) continue
    // ⚠️ The same PC under two entries (an old and a new one) is not another PC
    if (here.relay && e.relay && e.relay.agentPublicKey === here.relay.agentPublicKey) continue
    // ⚠️ Nor is another PC saved twice two PCs: one block, of the entry that answers (else the first / agy review)
    const twins = all.filter((x) => x.relay && e.relay && x.relay.agentPublicKey === e.relay.agentPublicKey)
    if (twins.length > 1 && (twins.find((x) => x.error === undefined && x.machine !== undefined) ?? twins[0]) !== e) continue
    const ids = twins.length > 0 ? twins.map((x) => x.endpointId) : [e.endpointId]
    const base = { endpointId: ids[0]!, entries: ids, machine: e.machine ?? e.label, here: false }
    const sessions = pickable(e.sessions)
    const pc = peerPcOf(e)
    // ⚠️ Whether it answers comes first: what it can do is known only from its answer
    const first = why(e, sessions)
    const reason = first === 'offline' || first === 'error' || first === 'loading' ? first : !mine ? 'here-no-relay' : !pc ? 'no-relay' : first
    out.push(reason || !pc ? { ...base, sessions: [], why: reason ?? 'no-relay' } : { ...base, sessions, link: { pc, transport: e.transport } })
  }
  return out
}

/** ★ A PC's line when nothing can be picked on it */
export function whyText(why: TeamPcWhy): string {
  switch (why) {
    case 'offline':
      return t('繋がっていません', 'Not connected')
    case 'error':
      return t('いま読めません', 'Cannot be read now')
    case 'loading':
      return t('読み込み中…', 'Loading…')
    case 'here-no-relay':
      return t('選べません（リーダーの PC が relay を使っていないため）', 'Cannot be picked from (the lead’s PC uses no relay)')
    case 'no-relay':
      return t('選べません（この PC が relay を使っていないか、nyan-team が古いため）', 'Cannot be picked from (it uses no relay, or its nyan-team is old)')
    case 'none':
      return t('空いているセッションはありません', 'No free session')
  }
}

/** ★ Trying again can help (the button beside the PC) */
export function canRetry(why: TeamPcWhy | undefined): boolean {
  return why === 'offline' || why === 'error'
}

/** The sessions ticked so far, each by its PC too (the same session id can be on two PCs) */
export type Ticks = ReadonlySet<string>
export function tickKey(endpointId: string, sessionId: string): string {
  return `${endpointId}\n${sessionId}`
}

/**
 * ★ What goes out: only ticked sessions still offered now. ⚠️ A tick is kept while its PC or session is not offered (a
 *   PC that dropped for a moment comes back with it), but never counted or sent meanwhile.
 */
export function pickedOn(pcs: readonly TeamPc[], ticks: Ticks): { pc: TeamPc; sessions: string[] }[] {
  return pcs
    .map((pc) => ({ pc, sessions: pc.sessions.map((s) => s.sessionId).filter((id) => ticks.has(tickKey(pc.endpointId, id))) }))
    .filter((x) => x.sessions.length > 0)
}

export type MakeTeamResult = { ok: true; members: string[]; told?: boolean } | { ok: false; reason: string }

/**
 * ★★ Invite on every other PC, then make the team on the lead's PC.
 * ⚠️ Never retried by itself (the person presses again: a new id and new invites every time).
 * ★ The approvals choice goes to each PC for its own members (never to another PC through the lead's / §12.4).
 */
export async function makeTeam(o: {
  lead: { transport: Pick<Transport, 'teamCreate'>; sessionId: string; pc?: PeerPc }
  picks: readonly { pc: TeamPc; sessions: string[] }[]
  approvals?: '3h' | '24h'
}): Promise<MakeTeamResult> {
  const total = o.picks.reduce((n, p) => n + p.sessions.length, 0)
  if (total === 0) return { ok: false, reason: t('セッションを選んでください', 'Pick sessions.') }
  if (total > MAX_TEAM_MEMBERS) return { ok: false, reason: t(`メンバーは ${MAX_TEAM_MEMBERS} 件までです`, `A team has at most ${MAX_TEAM_MEMBERS} members.`) }
  const says = (err: unknown): string => (err instanceof Error ? err.message : String(err))
  const approvals = o.approvals ? { approvals: o.approvals } : {}
  const members = o.picks.filter((p) => p.pc.here).flatMap((p) => p.sessions)
  const others = o.picks.flatMap((p) => (p.pc.here || !p.pc.link ? [] : [{ machine: p.pc.machine, link: p.pc.link, sessions: p.sessions }]))
  const leadPc = o.lead.pc
  if (others.length > 0 && !leadPc) return { ok: false, reason: whyText('here-no-relay') }
  const team = newTeamId()
  const asked = await Promise.allSettled(others.map((x) => x.link.transport.peerInvite({ team, lead: leadPc!, sessions: x.sessions, ...approvals })))
  const cancel = (): void => {
    asked.forEach((r, i) => {
      if (r.status === 'fulfilled') void others[i]!.link.transport.peerInviteCancel(r.value.invite).catch(() => undefined)
    })
  }
  const refused = asked.flatMap((r, i) => (r.status === 'rejected' ? [`${others[i]!.machine}: ${says(r.reason)}`] : []))
  if (refused.length > 0) {
    cancel()
    return { ok: false, reason: refused.join('\n') }
  }
  const peers = others.map((x, i) => ({ peer: x.link.pc, invite: (asked[i] as PromiseFulfilledResult<{ invite: string }>).value.invite, sessions: x.sessions }))
  try {
    const r = await o.lead.transport.teamCreate(o.lead.sessionId, {
      team,
      members,
      ...(members.length > 0 ? approvals : {}),
      ...(peers.length > 0 ? { peers } : {}),
    })
    return { ok: true, members: r.members, ...(r.told === undefined ? {} : { told: r.told }) }
  } catch (err) {
    cancel()
    return { ok: false, reason: says(err) }
  }
}
