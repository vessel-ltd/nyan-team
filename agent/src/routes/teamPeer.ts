// ★★ Teams across PCs — the endpoints (2026-11-30 / docs/TEAM.md §12 / beta, Plus).
//
// From the phone (a registered device or the tailnet, like every session route):
//   POST /peer-invite              the member PC (B): "let this agent key reach these sessions of mine, for this team"
//   POST /peer-invite/cancel       B: the phone gave up (the lead's PC refused)
//   POST /sessions/:id/team/peers  the lead's PC (A): "these sessions on that PC join the team this session leads"
//                                  (`create: true`: "… and this session, in no team yet, leads them" / §12.7)
//   POST /sessions/:id/team/create A: "this session, in no team yet, leads these sessions — on this PC, on others, or
//                                  both" (2027-01-02 / §12.8); `create: true` above is the same thing for one other PC
//
// Between the two agents (`via:'peer'` only — `auth.ts` `isPeerPath`; each names the team, checked against the grant):
//   on B (asked by A): join · send · read · pending · approve · remove · end · state
//   on A (asked by B): tell · left · alive
//
// ⚠️⚠️ Whoever asks, every member-side rule runs on B (the PC the member lives on) and every lead-side rule on A:
//    nothing a peer says widens what a lead may do (B re-checks `/` `!`, the delegation, the card's owner, …).

import { t } from '../../../shared/i18n.ts'
import { actorOf, requestStillAuthorized } from '../auth.ts'
import { discoverConfigDirs } from '../claude/configDirs.ts'
import { config } from '../config.ts'
import { broadcast } from '../events.ts'
import { machineName } from '../machine.ts'
import { HttpError, readJsonBody, type Ctx } from '../router.ts'
import {
  addHostedMembers,
  addRemoteMembers,
  approvalsActive,
  createTeam,
  createTeamFromPhone,
  leaderLive,
  leadTaken,
  MAX_TEAM_MEMBERS,
  membershipOf,
  memberNames,
  nextMemberNames,
  peerLed,
  removeMember,
  TEAM_APPROVAL_DURATIONS,
  teamActor,
  teamById,
  teamLeadBySession,
  type LocalPart,
  type PeerLeader,
  type RemoteMember,
  type Team,
  type TeamLeader,
  type TeamTool,
} from '../team.ts'
import { endTeam, fromPeerPC, leaderSessionNow, noteListed, sessionTitlesAsData, teamDeps, tellLeader, toolTag } from '../teamHooks.ts'
import type { PermissionRequest } from '../../../shared/types.ts'
import {
  addInvite,
  BOOT_ID,
  cancelInvite,
  claimInvite,
  grantPeer,
  logText,
  peerGrant,
  peerOf,
  peerPlan,
  peerRequest,
  peerSeen,
  noteSetUpBy,
  releasePeer,
  renamePeerUse,
  type PeerGrant,
} from '../teamPeer.ts'
import { addingFor, leftEarlyOf, noteJoined, noteLeftEarly, pruneToRoster, releaseAfterWords, remoteLeft, remotePeers, quietly } from '../teamPeerFlow.ts'
import { sameProcStart } from '../claude/sessionIndex.ts'
import { approveOn, bindLead, bindMember, CREATE_TEXT, grantBaseline, liveRows, pendingOf, readMember, refOf, sendToMember, statusOf, untilNextSecondMs, type ApproveBody, type MemberIn } from './team.ts'

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

function changed(): void {
  broadcast({ type: 'sessions-changed', at: new Date().toISOString() })
}

/** ★ Shown words for a peer's labels (a name, a profile): printable, short */
function label(v: unknown, max = 40): string {
  return typeof v === 'string' ? v.replace(/[^\p{L}\p{N}._@·:() -]/gu, '').slice(0, max) : ''
}

const PLAN_TEXT = {
  'no-relay': () => t('この PC は relay を使っていないので、ほかの PC とチームを組めません（ベータ: relay だけ）', 'This PC does not use a relay, so it cannot team up with other PCs (beta: relay only).'),
} as const

function planOk(): void {
  const p = peerPlan()
  if (p !== 'ok') throw new HttpError(402, PLAN_TEXT[p]())
}

function sessionList(v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_TEAM_MEMBERS) throw new HttpError(400, t('セッションを選んでください', 'Pick sessions.'))
  const out = v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length < 300)
  if (out.length !== v.length || new Set(out).size !== out.length) throw new HttpError(400, t('セッションの指定が正しくありません', 'The sessions are not valid.'))
  return out
}

// ── From the phone ───────────────────────────────────────────────────────────────────────────────────────────────

/**
 * ★ `POST /peer-invite` on the member PC (B): the phone introduces the lead's PC for some of this PC's sessions.
 *   body: `{ team, lead: { key, relay, machine }, sessions: [ids] }` ⇒ `{ invite }` (claimed by A within 3 minutes)
 */
export async function peerInvite(ctx: Ctx): Promise<unknown> {
  planOk()
  const body = await readJsonBody<{ team?: unknown; lead?: unknown; sessions?: unknown; approvals?: unknown }>(ctx.req)
  const team = str(body.team)
  if (!team || !/^[0-9a-f]{8}$/.test(team)) throw new HttpError(400, t('チームを指定してください', 'Name the team.'))
  const lead = typeof body.lead === 'object' && body.lead !== null ? (body.lead as Record<string, unknown>) : {}
  const p = await peerOf(lead)
  if (!p) throw new HttpError(400, t('リーダーの PC が分かりません（スマホでその PC を relay で登録してください）', 'The lead’s PC is unknown (register it on the phone over a relay).'))
  const sessions = sessionList(body.sessions)
  // ★ Each a live session here, in no team, bound to its process instance now (the join must find the same instance)
  const rows = await liveRows()
  const dirs = await discoverConfigDirs(config().configDirs)
  const procs: { sessionId: string; pid?: number; procStart?: string }[] = []
  for (const id of sessions) {
    const row = rows.find((r) => r.sessionId === id)
    if (!row) throw new HttpError(404, t('選んだセッションの1つが、いま動いていません', 'One of the picked sessions is not running now.'))
    if (membershipOf(id) || teamLeadBySession(id)) throw new HttpError(409, t('選んだセッションの1つは、もうチームに入っています', 'One of the picked sessions is already in a team.'))
    const m = await bindMember(row, refOf(row), dirs)
    procs.push({ sessionId: id, ...(m.pid !== undefined && m.procStart !== undefined ? { pid: m.pid, procStart: m.procStart } : {}) })
  }
  // ★ The person's choice on the phone (a name; the lengths are this PC's table). Unknown ⇒ refused, never "none"
  if (body.approvals !== undefined && body.approvals !== null && !(body.approvals === '3h' || body.approvals === '24h')) throw new HttpError(400, t('承認の任せの長さが分かりません', 'Unknown approvals duration.'))
  const approvals = body.approvals === '3h' || body.approvals === '24h' ? body.approvals : undefined
  const device = ctx.identity.via === 'device' ? ctx.identity.deviceId : undefined
  // ★ Revoked while the sessions were looked up: nothing is granted (round 2: a grant for a known PC takes the newest
  //   relay address, and would cut another phone's working link to it)
  if (!requestStillAuthorized(ctx.req)) throw new HttpError(403, t('この端末は失効しています', 'This phone has been revoked.'))
  const inv = addInvite({ fp: p.fp, team, sessions, procs, ...(approvals ? { approvals } : {}), by: actorOf(ctx.identity), ...(device ? { device, stillAllowed: () => requestStillAuthorized(ctx.req) } : {}) })
  grantPeer(p, `invite:${inv.id}`)
  console.log(`[team] invite ${inv.id} for team=${team} lead=${p.machine} sessions=${sessions.length} by=${actorOf(ctx.identity)}`)
  return { invite: inv.id }
}

/** ★ `POST /peer-invite/cancel` on B: the phone gave up on an invite (A refused, or the phone was closed) */
export async function peerInviteCancel(ctx: Ctx): Promise<unknown> {
  const body = await readJsonBody<{ invite?: unknown }>(ctx.req)
  const id = str(body.invite)
  if (id) cancelInvite(id)
  return { ok: true }
}

/** One add at a time per team (two phones adding at once would reserve the same names) */
const adding = new Map<string, Promise<unknown>>()

/**
 * ★ `POST /sessions/:id/team/peers` on the lead's PC (A): sessions on another PC join the team this session leads.
 *   body: `{ team, peer: { key, relay, machine }, invite, sessions: [ids], create? }` (the invite the phone just got from B)
 *   ★ `create: true` (2026-12-31 / docs/TEAM.md §12.7): the session is in no team yet, and leads a new one with these
 *     members; `team` is then the id the phone made up for it (B's invite names it before it exists here).
 */
export async function phoneTeamPeers(ctx: Ctx): Promise<unknown> {
  planOk()
  const id = ctx.params.id
  if (!id) throw new HttpError(400, t('セッションを指定してください', 'Name a session.'))
  const body = await readJsonBody<{ team?: unknown; peer?: unknown; invite?: unknown; sessions?: unknown; create?: unknown }>(ctx.req)
  const shown = str(body.team)
  const invite = str(body.invite)
  if (!shown || !invite) throw new HttpError(400, t('チームと招待を指定してください', 'Name the team and the invite.'))
  const sessions = sessionList(body.sessions)
  const p = await peerOf(typeof body.peer === 'object' && body.peer !== null ? (body.peer as Record<string, unknown>) : {})
  if (!p) throw new HttpError(400, t('メンバーの PC が分かりません（スマホでその PC を relay で登録してください）', 'The members’ PC is unknown (register it on the phone over a relay).'))
  // ⚠️ Only a plain `true` (anything else present is refused, never read as "add")
  if (body.create !== undefined && typeof body.create !== 'boolean') throw new HttpError(400, t('指定が正しくありません', 'Not a valid request.'))
  return oneAtATime(shown, () =>
    body.create === true ? createFromPhone(ctx, id, shown, [], undefined, [{ p, invite, sessions }]) : addPeers(ctx, id, shown, invite, sessions, p),
  )
}

async function oneAtATime(team: string, act: () => Promise<unknown>): Promise<unknown> {
  const prev = adding.get(team) ?? Promise.resolve()
  const run = prev.catch(() => undefined).then(act)
  adding.set(team, run)
  try {
    return await run
  } finally {
    if (adding.get(team) === run) adding.delete(team)
  }
}

type PeerPcIn = NonNullable<Awaited<ReturnType<typeof peerOf>>>
interface PeerPick {
  p: PeerPcIn
  invite: string
  sessions: string[]
}

/**
 * ★★ `POST /sessions/:id/team/create` on the lead's PC (A) (2027-01-02 / user request / docs/TEAM.md §12.8 / Vikunja #14):
 *   the person picked, on one screen of the phone, sessions of this PC and of others, and this session — in no team —
 *   leads them.
 *   body: `{ team, members: [ids here], approvals?, peers?: [{ peer, invite, sessions }] }` (`team`: an id the phone made up)
 * ★ `approvals` is for the members **here**; each other PC holds its own in its invite (that PC takes it from the phone
 *   only / §12.4).
 */
export async function phoneTeamCreate(ctx: Ctx): Promise<unknown> {
  const id = ctx.params.id
  if (!id) throw new HttpError(400, t('セッションを指定してください', 'Name a session.'))
  const body = await readJsonBody<{ team?: unknown; members?: unknown; approvals?: unknown; peers?: unknown }>(ctx.req)
  const team = str(body.team)
  if (!team || !/^[0-9a-f]{8}$/.test(team)) throw new HttpError(400, t('チームを指定してください', 'Name the team.'))
  // ⚠️ Unknown ⇒ refused, never "none" (the screen and the agent would disagree)
  if (body.approvals !== undefined && !(body.approvals === '3h' || body.approvals === '24h')) throw new HttpError(400, t('承認の任せの長さが分かりません', 'Unknown approvals duration.'))
  const approvals = body.approvals
  const here = body.members === undefined || (Array.isArray(body.members) && body.members.length === 0) ? [] : sessionList(body.members)
  if (body.peers !== undefined && (!Array.isArray(body.peers) || body.peers.length > MAX_TEAM_MEMBERS)) throw new HttpError(400, t('指定が正しくありません', 'Not a valid request.'))
  const peers: PeerPick[] = []
  for (const x of (body.peers ?? []) as unknown[]) {
    const o = typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {}
    const invite = str(o.invite)
    const p = await peerOf(typeof o.peer === 'object' && o.peer !== null ? (o.peer as Record<string, unknown>) : {})
    if (!p) throw new HttpError(400, t('メンバーの PC が分かりません（スマホでその PC を relay で登録してください）', 'The members’ PC is unknown (register it on the phone over a relay).'))
    // ⚠️ One entry per PC (two would share its grant, and one's failure would let go of the other's)
    if (!invite || peers.some((y) => y.p.fp === p.fp)) throw new HttpError(400, t('指定が正しくありません', 'Not a valid request.'))
    peers.push({ p, invite, sessions: sessionList(o.sessions) })
  }
  const total = here.length + peers.reduce((n, x) => n + x.sessions.length, 0)
  if (total === 0) throw new HttpError(400, t('セッションを選んでください', 'Pick sessions.'))
  if (total > MAX_TEAM_MEMBERS) throw new HttpError(400, t(`メンバーは ${MAX_TEAM_MEMBERS} 人までです`, `A team has at most ${MAX_TEAM_MEMBERS} members.`))
  // ★ A relay is needed only to reach another PC
  if (peers.length > 0) planOk()
  return oneAtATime(team, () => createFromPhone(ctx, id, team, here, approvals, peers))
}

async function addPeers(ctx: Ctx, sessionId: string, shown: string, invite: string, sessions: string[], p: PeerPcIn): Promise<unknown> {
  const team = teamLeadBySession(sessionId)
  if (!team || peerLed(team)) throw new HttpError(404, t('このセッションが率いるチームはありません', 'This session leads no team.'))
  if (team.id !== shown) throw new HttpError(409, t('チームが替わりました。画面を開き直してください', 'The team has changed. Open the screen again.'))
  if (!leaderLive(team, teamDeps()) || !leaderSessionNow(team)) throw new HttpError(409, t('リーダーのセッションをいま確かめられません', 'Cannot verify the lead session now.'))
  if (memberNames(team).length + sessions.length > MAX_TEAM_MEMBERS) throw new HttpError(409, t(`メンバーは ${MAX_TEAM_MEMBERS} 人までです`, `A team has at most ${MAX_TEAM_MEMBERS} members.`))
  const names = nextMemberNames(team, sessions.length)
  // ★ Reserved now, whatever happens next: a join whose answer is lost may still hold them there (codex review: the next
  //   add, to another PC, got the same names)
  team.nextName = Math.max(team.nextName ?? 0, ...names.map((n) => Number(n.slice(1))))
  // ★ B may call back for this team from now on (its reports, its checks). The add holds the grant until it is over
  //   (a member on B leaving meanwhile must not let it go mid-join / agy review)
  // ★ Revoked meanwhile: nothing is granted (round 2: see `peerInvite`)
  if (!requestStillAuthorized(ctx.req)) throw new HttpError(403, t('この端末は失効しています', 'This phone has been revoked.'))
  addingFor(team.id, p.fp, 1)
  const g = grantPeer(p, `team:${team.id}`)
  try {
    const j = await askJoin(ctx, { teamId: team.id, leader: team.leader }, g, p, invite, names)
    // ★★ The phone asking was revoked while B answered (round 1): nothing is added, and B lets the names go
    if (!requestStillAuthorized(ctx.req)) {
      await letGo(g, team.id, names)
      console.log(`[team] add dropped team=${team.id} @ ${p.machine}: the phone was revoked meanwhile by=${actorOf(ctx.identity)}`)
      throw new HttpError(403, t('この端末は失効しています', 'This phone has been revoked.'))
    }
    // ⚠️ The team may have ended meanwhile, or B answered something else: B lets **these** names go (never the team:
    //    earlier members there stay / agy review)
    if (j.members.length !== names.length || leftEarlyOf(team.id, p.fp, names) || teamById(team.id) !== team || !addRemoteMembers(team, j.members)) {
      await letGo(g, team.id, names)
      console.log(`[team] add dropped team=${team.id} @ ${p.machine}: the team changed or the answer did not match by=${actorOf(ctx.identity)}`)
      throw new HttpError(409, t('チームが変わったので、追加をやめました。画面を開き直してください', 'The team changed, so nothing was added. Open the screen again.'))
    }
    noteRemotes(ctx, team, j.members)
    console.log(`[team] added team=${team.id} ${j.members.map((m) => `${m.name}:${m.tool}`).join(',')} @ ${p.machine} by=${actorOf(ctx.identity)}`)
    changed()
    const told = await tellLeader(
      team,
      t(
        `[nyan-team] 人がスマホから、ほかの PC（${p.machine}）のメンバーをチームに足しました:\n${remoteLines(p, j).join('\n')}\n頼み方はほかのメンバーと同じです（nyan team send ${j.members[0]!.name} --file <file>・nyan team status）。${mayAnswerText(j)}`,
        `[nyan-team] The human added members on another PC (${p.machine}) from the phone:\n${remoteLines(p, j).join('\n')}\nReach them like the others (nyan team send ${j.members[0]!.name} --file <file>, nyan team status). ${mayAnswerText(j)}`,
      ),
      // ⚠️ Not after it ended: another phone can disband it before this is written, or while it waits for a busy Codex or
      //    agy lead (`recheck`: asked again when it is sent / codex review)
      () => teamById(team.id) === team,
      { waitForStopped: true, recheck: true },
    )
    return { ok: true, members: j.members.map((m) => m.name), told }
  } finally {
    addingFor(team.id, p.fp, -1)
    releaseAfterWords(p.fp, team.id)
  }
}

/** ★ A picked session as the phone's user knows it (its title: a short ref means nothing on the phone) */
function pickedName(row: { title: string; sessionId: string }): string {
  const title = row.title.replace(/\s+/g, ' ').trim()
  return title.length > 40 ? `${title.slice(0, 40)}…` : title || refOf(row)
}

/**
 * ★★ The session is in no team: the phone makes it the lead of a new team with these sessions here and on other PCs
 *    (2026-12-31 for one other PC / §12.7; 2027-01-02 for any mix / §12.8).
 * ★ The person's tap is the approval (the phone can already type into this session and the members').
 * ⚠️⚠️ All or nothing: every other PC is asked first, all at once; the team is made — members here and there together —
 *    only when all took theirs in, in one step with the last checks (nothing awaited). If one did not, the others let
 *    theirs go again and nothing here has changed.
 */
async function createFromPhone(ctx: Ctx, sessionId: string, teamId: string, here: string[], approvals: '3h' | '24h' | undefined, peers: PeerPick[]): Promise<unknown> {
  if (!/^[0-9a-f]{8}$/.test(teamId)) throw new HttpError(400, t('チームを指定してください', 'Name the team.'))
  const rows = await liveRows()
  const row = rows.find((r) => r.sessionId === sessionId)
  if (!row) throw new HttpError(404, t('このセッションはいま動いていません', 'This session is not running now.'))
  const dirs = await discoverConfigDirs(config().configDirs)
  const lead = await bindLead(sessionId, undefined, dirs)
  // ★ Said before the other PCs are asked; judged again when the team is made
  const taken = leadTaken(sessionId)
  if (taken) throw new HttpError(409, CREATE_TEXT[taken]())
  if (teamById(teamId)) throw new HttpError(409, t('チームが替わりました。画面を開き直してください', 'The team has changed. Open the screen again.'))
  // ★ The members here, each bound to its process instance now
  const locals: MemberIn[] = []
  const titles: string[] = []
  for (const id of here) {
    if (id === sessionId) throw new HttpError(400, CREATE_TEXT['leader-is-member']())
    const hits = rows.filter((r) => r.sessionId === id)
    if (hits.length === 0) throw new HttpError(404, t('選んだセッションの1つが、いま動いていません', 'One of the picked sessions is not running now.'))
    // ⚠️ Shown by two profiles at once: which process was picked cannot be told (as in `teamCandidates`)
    if (hits.length > 1) throw new HttpError(409, t(`「${pickedName(hits[0]!)}」は2か所で開いています`, `"${pickedName(hits[0]!)}" is open in two places.`))
    if (membershipOf(id) || teamLeadBySession(id)) throw new HttpError(409, t('選んだセッションの1つは、もうチームに入っています', 'One of the picked sessions is already in a team.'))
    locals.push(await bindMember(hits[0]!, pickedName(hits[0]!), dirs))
    titles.push(hits[0]!.title)
  }
  // ★ What would refuse the members here is said before another PC is asked (read again when the team is made)
  if (locals.length > 0) grantBaseline(locals, approvals)
  // ★ Revoked meanwhile: nothing is granted (as in `addPeers`)
  if (!requestStillAuthorized(ctx.req)) throw new HttpError(403, t('この端末は失効しています', 'This phone has been revoked.'))
  const leader = lead.leader(row.account)
  let next = locals.length
  const asks = peers.map((x) => ({ ...x, names: x.sessions.map(() => `m${++next}`) }))
  for (const a of asks) addingFor(teamId, a.p.fp, 1)
  try {
    const granted = asks.map((a) => ({ ...a, g: grantPeer(a.p, `team:${teamId}`) }))
    const got = await Promise.allSettled(granted.map((a) => askJoin(ctx, { teamId, leader }, a.g, a.p, a.invite, a.names)))
    /** ⚠️ The ones that took theirs in let them go (one that refused or was lost has been told already: `askJoin`) */
    const undo = async (why: string): Promise<void> => {
      await Promise.all(granted.filter((_, i) => got[i]!.status === 'fulfilled').map((a) => letGo(a.g, teamId, a.names)))
      console.log(`[team] not made from the phone team=${teamId} lead=${refOf({ sessionId })}: ${why} by=${actorOf(ctx.identity)}`)
    }
    const failed = got.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failed.length > 0) {
      await undo(`${failed.length} of ${asks.length} PCs did not take their members in`)
      // ★ Each names its PC already; all of them are said (one after the other would take as many tries)
      const errs = failed.map((f) => f.reason as unknown)
      const first = errs[0]
      throw new HttpError(first instanceof HttpError ? first.status : 500, [...new Set(errs.map((e) => (e instanceof Error ? e.message : String(e))))].join('\n'))
    }
    const joined = got.map((r) => (r as PromiseFulfilledResult<Joined>).value)
    if (!requestStillAuthorized(ctx.req)) {
      await undo('the phone was revoked meanwhile')
      throw new HttpError(403, t('この端末は失効しています', 'This phone has been revoked.'))
    }
    // ⚠️⚠️ No await from here to the team (the grant's baseline is this moment)
    let team: Team | undefined
    let refused: HttpError | undefined
    try {
      // ★ Each PC answered for every name, and none of them has left there since
      const matched = joined.every((j, i) => j.members.length === asks[i]!.names.length && !leftEarlyOf(teamId, asks[i]!.p.fp, asks[i]!.names))
      // ⚠️ The lead first: this read can be slow on macOS (`ps`), and the baseline must be the last thing before the team
      //    (an approval that began in between would count as after the grant / codex review)
      const ready = matched && lead.still()
      const local: LocalPart | undefined = locals.length > 0 ? { members: locals, ...(approvals ? { approvals } : {}), baseline: grantBaseline(locals, approvals) } : undefined
      if (ready) {
        const r = createTeamFromPhone(leader, teamId, local, joined.flatMap((j) => j.members))
        if (r.ok) team = r.team
        else if (r.reason === 'member-in-team' || r.reason === 'member-is-leader') refused = new HttpError(409, CREATE_TEXT[r.reason]())
      }
    } catch (err) {
      // (`grantBaseline`: a member here changed while the other PCs answered)
      refused = err instanceof HttpError ? err : new HttpError(500, err instanceof Error ? err.message : String(err))
    }
    if (!team) {
      await undo('something changed meanwhile, or an answer did not match')
      throw refused ?? new HttpError(409, t('このセッションが変わったか、ほかのチームに入ったので、チームは作りませんでした。画面を開き直してください', 'This session changed or joined a team meanwhile, so no team was made. Open the screen again.'))
    }
    return await madeFromPhone(ctx, team, titles, asks.map((a, i) => ({ p: a.p, j: joined[i]! })))
  } finally {
    for (const a of asks) {
      addingFor(teamId, a.p.fp, -1)
      releaseAfterWords(a.p.fp, teamId)
    }
  }
}

/** ★ The team exists: recorded, shown, and its lead told */
async function madeFromPhone(ctx: Ctx, team: Team, titles: string[], others: { p: PeerPcIn; j: Joined }[]): Promise<unknown> {
  const device = ctx.identity.via === 'device' ? ctx.identity.deviceId : undefined
  // ★ Revoking this phone takes out what it brought in, here too (a delegation made from a stolen phone goes with it)
  for (const m of team.members) noteSetUpBy(`local:${team.id}/${m.name}`, device)
  for (const o of others) noteRemotes(ctx, team, o.j.members)
  console.log(
    `[team] created from the phone team=${team.id} lead=${refOf({ sessionId: team.leader.sessionId })} ` +
      [...team.members.map((m) => `${m.name}:${m.tool}`), ...others.flatMap((o) => o.j.members.map((m) => `${m.name}:${m.tool} @ ${o.p.machine}`))].join(',') +
      `${team.approvals ? ` approvals=${team.approvals.duration}` : ''} by=${actorOf(ctx.identity)}`,
  )
  changed()
  // ⚠️ By name, now: a member can leave during the wait below, and the titles go by position (codex and agy review)
  const titleOf = new Map(team.members.map((m, i) => [m.name, titles[i]]))
  // ★ As for a team made on the PC: an agy call made in the grant's own second reads as before it (`teamCreate`)
  if (team.approvals && team.members.some((m) => m.tool === 'agy')) await new Promise((res) => setTimeout(res, untilNextSecondMs(Date.now())))
  const blocks: string[] = []
  // ⚠️ (who left during the wait is not introduced)
  const still = others.map((o) => ({ p: o.p, j: { ...o.j, members: o.j.members.filter((m) => team.remote?.some((x) => x.name === m.name)) } })).filter((o) => o.j.members.length > 0)
  if (team.members.length > 0) {
    const lines = team.members.map((m) => `${m.name}（${toolTag(m)} · ${m.account}）`)
    const named = team.members.flatMap((m) => {
      const title = titleOf.get(m.name)
      return title ? [`${m.name}: ${oneTitle(title)}`] : []
    })
    if (named.length > 0) lines.push(sessionTitlesAsData(named.join('\n')))
    const until = team.approvals ? new Date(team.approvals.untilMs).toISOString() : undefined
    blocks.push(
      `${t('この PC のセッション:', 'Sessions on this PC:')}\n${lines.join('\n')}\n` +
        (until
          ? t(`人は、これらのメンバーの承認をあなたが答えてよいと決めました（${until} まで。計画の承認は人）。`, `The human let you answer these members’ approvals (until ${until}; plan approvals stay with the human).`)
          : t('これらのメンバーの承認は人が答えます。', 'The human answers these members’ approvals.')),
    )
  }
  for (const o of still) blocks.push(`${t(`別の PC（${o.p.machine}）のセッション:`, `Sessions on another PC (${o.p.machine}):`)}\n${remoteLines(o.p, o.j).join('\n')}\n${mayAnswerText(o.j)}`)
  const told = await tellLeader(
    team,
    // ★ A lead made from the phone has not read the skill (it did not run /nyan-team): it is told where the rules are,
    //   that the team exists already, and to wait for the person (nothing is asked of the members by itself)
    t(
      `[nyan-team] 人がスマホで、あなたをリーダーにしてチーム（${team.id}）を作りました。\n${blocks.join('\n')}\nチームはもうできています（create もメンバー選びも要りません）。頼み方・返事の読み方・承認の答え方は nyan-team のスキル（${skillName(team)}）にあります。メンバーに頼む前に読んでください。今の様子は nyan team status で確かめられます。人から頼まれるまで、メンバーには何も送らず待ってください。`,
      `[nyan-team] The human made you, from the phone, the lead of a team (${team.id}).\n${blocks.join('\n')}\nThe team exists already (no create, no picking of members). How to send work, read results and answer approvals is in the nyan-team skill (${skillName(team)}): read it before you ask the members anything. nyan team status shows how they are. Send the members nothing until the human asks you for something.`,
    ),
    // ⚠️ Not after it ended (as in `addPeers`)
    () => teamById(team.id) === team,
    { waitForStopped: true, recheck: true },
  )
  return { ok: true, members: [...team.members, ...still.flatMap((o) => o.j.members)].map((m) => m.name), told }
}

/** ★ How the lead's own tool names the skill */
function skillName(team: Team): string {
  return team.leader.tool === 'codex' ? '$nyan-team' : team.leader.tool === 'agy' ? 'nyan-team' : '/nyan-team'
}

/** ★ What another PC answered to a join */
interface Joined {
  members: RemoteMember[]
  /** Its sessions' titles: that PC's words (data) */
  titles: { name?: unknown; title?: unknown }[]
}

function oneTitle(s: string): string {
  return s.replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, 120)
}

function noteRemotes(ctx: Ctx, team: Team, members: readonly RemoteMember[]): void {
  for (const m of members) noteSetUpBy(`remote:${team.id}/${m.name}`, ctx.identity.via === 'device' ? ctx.identity.deviceId : undefined)
}

/** ★ The members on another PC as the lead is told of them */
function remoteLines(p: { machine: string }, j: Joined): string[] {
  const lines = j.members.map((m) => `${m.name}（${toolTag(m)} · ${m.account} @ ${m.machine}）`)
  // ★★ Session titles come from B: data, in a fence made here, never beside nyan-team's own words (2026-12-08 security review)
  const named = j.members.flatMap((m) => {
    const title = j.titles.find((x) => x.name === m.name)?.title
    return typeof title === 'string' && title ? [`${m.name}: ${oneTitle(title)}`] : []
  })
  if (named.length > 0) lines.push(fromPeerPC(p.machine, named.join('\n')))
  return lines
}

function mayAnswerText(j: Joined): string {
  const until = j.members[0]?.approvalsUntil
  return until
    ? t(`その PC によると、人はこれらのメンバーの承認をあなたが答えてよいと決めました（${until} まで・その PC の時計。答えてよいかはその PC が決めます）。`, `That PC says the human let you answer these members’ approvals (until ${until}, that PC’s clock; that PC decides which answers it takes).`)
    : t('これらのメンバーの承認は人が答えます。', 'The human answers these members’ approvals.')
}

/** ⚠️ The names B may have taken in are taken out again (its answer may be lost after it did); B's roster check backs this up */
async function letGo(g: PeerGrant, teamId: string, names: readonly string[]): Promise<void> {
  await Promise.all(names.map((n) => peerRequest(g, { method: 'POST', path: '/peer/team/remove', body: { team: teamId, boot: BOOT_ID, member: n }, timeoutMs: 10_000 }).catch(() => undefined)))
}

/**
 * ★ Ask another PC to take its picked sessions in, under `names`. Throws the HttpError saying why not (it names that PC);
 *   after one whose answer was lost, that PC has been told to let them go.
 * ⚠️ The caller checks that every name was answered for, and lets them go when the team is not made or changed after all.
 */
async function askJoin(ctx: Ctx, plan: { teamId: string; leader: TeamLeader }, g: PeerGrant, p: { fp: string; machine: string }, invite: string, names: string[]): Promise<Joined> {
  const { teamId, leader: l } = plan
  let res: Awaited<ReturnType<typeof peerRequest>>
  try {
    res = await peerRequest(g, {
      method: 'POST',
      path: '/peer/team/join',
      timeoutMs: 20_000,
      body: {
        invite,
        team: teamId,
        boot: BOOT_ID,
        names,
        leader: {
          short: refOf({ sessionId: l.sessionId }),
          tool: l.tool ?? 'claude',
          account: `${toolTag({ tool: (l.tool ?? 'claude') as TeamTool })} · ${l.account}`,
          machine: machineName(),
        },
      },
    })
  } catch (err) {
    await letGo(g, teamId, names)
    console.log(`[team] add failed team=${teamId} @ ${p.machine}: ${logText(err)} by=${actorOf(ctx.identity)}`)
    throw new HttpError(503, t(`${p.machine} に繋がりません（${err instanceof Error ? err.message : String(err)}）`, `Cannot reach ${p.machine} (${err instanceof Error ? err.message : String(err)}).`))
  }
  const said = typeof res.body === 'object' && res.body !== null ? (res.body as { error?: unknown; members?: unknown; approvalsUntil?: unknown }) : {}
  // ★★ Never echo B's string into the lead's notice (2026-12-08 security review: newlines in it spoke as nyan-team).
  //    Parsed, then written by this PC. ⚠️ Re-serialising is the point (`Date.parse` accepts trailing text in brackets).
  const untilMs = typeof said.approvalsUntil === 'string' && said.approvalsUntil.length <= 40 ? Date.parse(said.approvalsUntil) : NaN
  const approvalsUntil = Number.isFinite(untilMs) ? new Date(untilMs).toISOString() : undefined
  if (res.status !== 200 || !Array.isArray(said.members)) {
    // ⚠️ A 200 that says nothing usable may still have taken them in
    if (res.status === 200) await letGo(g, teamId, names)
    console.log(`[team] add ${res.status === 200 ? 'failed (bad answer)' : res.status >= 500 ? 'failed' : 'refused'} team=${teamId} @ ${p.machine}: HTTP ${res.status}${typeof said.error === 'string' ? ` ${logText(said.error)}` : ''} by=${actorOf(ctx.identity)}`)
    throw new HttpError(res.status >= 400 && res.status < 600 ? res.status : 502, typeof said.error === 'string' ? `${p.machine}: ${said.error}` : `${p.machine}: HTTP ${res.status}`)
  }
  const members: RemoteMember[] = []
  for (const x of said.members as unknown[]) {
    const o = typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {}
    const name = str(o.name)
    const sid = str(o.sessionId)
    const tool = o.tool === 'codex' || o.tool === 'agy' ? o.tool : 'claude'
    // ⚠️ Only the names asked for, each once (the caller counts them: an answer short of one is no answer)
    if (!name || !names.includes(name) || members.some((m) => m.name === name) || !sid) continue
    members.push({ name, sessionId: sid, tool, account: label(o.account), peer: p.fp, machine: p.machine, ...(approvalsUntil ? { approvalsUntil } : {}) })
  }
  return { members, titles: (said.members as unknown[]).flatMap((x) => (typeof x === 'object' && x !== null ? [x as Joined['titles'][number]] : [])) }
}

// ── Between agents: the member PC's side (asked by the lead's PC) ────────────────────────────────────────────────

interface PeerBody {
  team?: unknown
  boot?: unknown
  member?: unknown
  [k: string]: unknown
}

/** ★ The team this PC hosts for the asking peer (same lead PC, same run) — or 404 */
function hosted(ctx: Ctx, body: PeerBody): Team & { leader: PeerLeader } {
  const fp = ctx.identity.deviceId
  peerSeen(fp)
  const id = str(body.team)
  const team = id ? teamById(id) : undefined
  if (!team || !peerLed(team) || team.leader.peer !== fp || team.leader.boot !== body.boot) {
    throw new HttpError(404, t('この PC はそのチームを預かっていません', 'This PC does not host that team.'))
  }
  return team
}

function hostedMember(team: Team, ref: unknown) {
  const name = str(ref)
  const m = name ? team.members.find((x) => x.name === name) : undefined
  if (!m) throw new HttpError(404, t(`メンバー「${name ?? ''}」はこの PC にいません`, `No member "${name ?? ''}" on this PC.`))
  return m
}

/** ★ `join`: the lead's PC claims the phone's invite; the sessions become members of a team hosted here */
export async function peerJoin(ctx: Ctx): Promise<unknown> {
  planOk()
  const fp = ctx.identity.deviceId
  // ★ It asked just now (a grant made earlier for an invite carries an old time / agy review)
  peerSeen(fp)
  const body = await readJsonBody<PeerBody & { invite?: unknown; names?: unknown; leader?: unknown }>(ctx.req)
  const teamId = str(body.team)
  const boot = str(body.boot)
  if (!teamId || !boot || !/^[0-9a-f]{16}$/.test(boot)) throw new HttpError(400, t('チームが分かりません', 'The team is unknown.'))
  const inv = claimInvite(str(body.invite) ?? '', fp, teamId)
  if (!inv) throw new HttpError(403, t('招待が見つかりません（期限が切れたか、もう使われました）。スマホからもう一度足してください', 'No such invite (it expired or was used). Add them again from the phone.'))
  // ⚠️ From here the invite is used up: whatever fails, its grant goes too (nothing else would ever release it)
  try {
    return await joinWith(inv, fp, teamId, boot, body)
  } catch (err) {
    releasePeer(fp, `invite:${inv.id}`)
    throw err instanceof HttpError ? err : new HttpError(409, err instanceof Error ? err.message : String(err))
  }
}

async function joinWith(
  inv: { id: string; sessions: string[]; procs: { sessionId: string; pid?: number; procStart?: string }[]; approvals?: '3h' | '24h'; by: string; device?: string; stillAllowed?: () => boolean },
  fp: string,
  teamId: string,
  boot: string,
  body: { names?: unknown; leader?: unknown },
): Promise<unknown> {
  const names = Array.isArray(body.names) ? body.names.filter((x): x is string => typeof x === 'string' && /^m\d{1,3}$/.test(x)) : []
  if (names.length !== inv.sessions.length || new Set(names).size !== names.length) throw new HttpError(400, t('名前が合いません', 'The names do not match.'))
  const lead = typeof body.leader === 'object' && body.leader !== null ? (body.leader as Record<string, unknown>) : {}
  // ★★ The delegation is the person's choice on the phone, carried by the invite; whatever the lead's PC says is ignored
  const approvals = inv.approvals
  const rows = await liveRows()
  const dirs = await discoverConfigDirs(config().configDirs)
  const members: MemberIn[] = []
  for (const id of inv.sessions) {
    const row = rows.find((r) => r.sessionId === id)
    if (!row) throw new HttpError(409, t('選んだセッションの1つが、もう動いていません', 'One of the picked sessions is no longer running.'))
    const m = await bindMember(row, refOf(row), dirs)
    // ⚠️ The very instance the phone picked (a resume in between is another session's process / codex review)
    const was = inv.procs.find((x) => x.sessionId === id)
    if (was?.pid !== undefined && (m.pid !== was.pid || m.procStart === undefined || !sameProcStart(m.procStart, was.procStart!))) {
      throw new HttpError(409, t('選んだセッションの1つが、選んだあとで替わりました。スマホから選び直してください', 'One of the picked sessions was replaced after it was picked. Pick again on the phone.'))
    }
    members.push(m)
  }
  // ★★ The phone that invited was revoked while the sessions were looked up (round 1): a claimed invite is not in
  //    `invites` any more, so the revocation could not cancel it
  if (inv.stillAllowed && !inv.stillAllowed()) throw new HttpError(403, t('招待したスマホは失効しています', 'The phone that invited has been revoked.'))
  // ⚠️⚠️ No await from here to `createTeam` (the grant's baseline is this moment, as for a team made here)
  // ★ A second add: only the new members' cards stay the person's (the others' are already judged by the grant)
  const baseline = grantBaseline(members, approvals, teamById(teamId) !== undefined)
  const g = peerGrant(fp)
  if (!g) throw new HttpError(409, t('この PC との連携は終わっています', 'The link with this PC has ended.'))
  const leader: PeerLeader = {
    tool: 'peer',
    sessionId: `peer:${fp.slice(0, 12)}:${teamId}`,
    account: label(lead.account),
    peer: fp,
    machine: g.machine || label(lead.machine),
    short: label(lead.short, 16) || '?',
    boot,
  }
  const now = Date.now()
  // ★ A second add from the same lead (same PC, same run): the members join the team already hosted here
  const already = teamById(teamId)
  if (already) {
    if (!peerLed(already) || already.leader.peer !== fp || already.leader.boot !== boot) throw new HttpError(409, t('そのチームはこの PC の別のチームと重なります', 'That team clashes with another team on this PC.'))
    // ⚠️ One delegation per hosted team: a second add carries the same choice, or is refused (a new member never
    //    inherits a grant the person did not give it / codex review)
    const activeNow = approvalsActive(already) ? already.approvals!.duration : undefined
    if (activeNow !== approvals) {
      throw new HttpError(
        409,
        activeNow
          ? t(`${already.leader.machine} のリーダーには、この PC のメンバーの承認を任せています（${activeNow}）。同じ設定で足してください`, `This PC’s members already let the lead answer their approvals (${activeNow}). Add with the same setting.`)
          : t('この PC のメンバーの承認は任せていないので、任せずに足してください（任せるならチームを作り直す）', 'This PC’s members do not delegate their approvals: add without it (or make the team again).'),
      )
    }
    const added = addHostedMembers(already, members, names, baseline, now)
    if (!added.ok) throw new HttpError(409, CREATE_TEXT[added.reason]())
    renamePeerUse(fp, `invite:${inv.id}`, `team:${teamId}`)
    for (const n of names) noteSetUpBy(`hosted:${teamId}/${n}`, inv.device)
    noteJoined(teamId, names)
    console.log(`[team] hosting more for team=${teamId} members=${names.join(',')} invited-by=${inv.by}`)
    changed()
    return {
      members: already.members.filter((m) => names.includes(m.name)).map((m) => ({ name: m.name, sessionId: m.sessionId, tool: m.tool, account: m.account, title: rows.find((x) => x.sessionId === m.sessionId)?.title ?? '' })),
      ...(activeNow ? { approvalsUntil: new Date(already.approvals!.untilMs).toISOString() } : {}),
    }
  }
  const r = createTeam(leader, members, approvals, now, baseline.waiting, baseline.waitingNow, baseline.cardless, { id: teamId, names })
  if (!r.ok) throw new HttpError(409, CREATE_TEXT[r.reason]())
  renamePeerUse(fp, `invite:${inv.id}`, `team:${teamId}`)
  for (const n of names) noteSetUpBy(`hosted:${teamId}/${n}`, inv.device)
  noteJoined(teamId, names)
  console.log(
    `[team] hosting team=${teamId} for the lead on ${leader.machine} members=${r.team.members.map((m) => `${m.name}:${m.sessionId.slice(0, 8)}`).join(',')}` +
      `${r.team.approvals ? ` approvals=${r.team.approvals.duration}` : ''} invited-by=${inv.by}`,
  )
  changed()
  return {
    members: r.team.members.map((m) => ({ name: m.name, sessionId: m.sessionId, tool: m.tool, account: m.account, title: rows.find((x) => x.sessionId === m.sessionId)?.title ?? '' })),
    ...(r.team.approvals ? { approvalsUntil: new Date(r.team.approvals.untilMs).toISOString() } : {}),
  }
}

export async function peerSend(ctx: Ctx): Promise<unknown> {
  const body = await readJsonBody<PeerBody & { text?: unknown }>(ctx.req)
  const team = hosted(ctx, body)
  return sendToMember(team, hostedMember(team, body.member), typeof body.text === 'string' ? body.text : '')
}

/** Under the tunnel's frame (256 KB) with room for the envelope and JSON escapes: counted in UTF-8 bytes */
const READ_MAX_BYTES = 100_000
const PENDING_MAX_BYTES = 150_000
/** One card asked by its ref (still under the tunnel's 256 KiB frame with the envelope) */
const ONE_CARD_MAX_BYTES = 220_000

export async function peerRead(ctx: Ctx): Promise<unknown> {
  const body = await readJsonBody<PeerBody & { last?: unknown }>(ctx.req)
  const team = hosted(ctx, body)
  const member = hostedMember(team, body.member)
  const n = Math.min(40, Math.max(1, Number(body.last ?? 10) || 10))
  // ★ Bounded before it is fenced (cutting a fenced text drops its opening marker / codex · agy review)
  const r = await readMember(team, member, n, READ_MAX_BYTES)
  // ⚠️ Still that team's member after the read (taken out meanwhile ⇒ its words are not the lead's any more / codex)
  stillHosted(ctx, team, member)
  return r
}

export async function peerPending(ctx: Ctx): Promise<unknown> {
  const body = await readJsonBody<PeerBody & { ref?: unknown; member?: unknown }>(ctx.req)
  const team = hosted(ctx, body)
  const cards = new Map<object, PermissionRequest>()
  // ★ One card whole by its ref (what the lead reads before answering a long one), or the listing (long ones in part)
  const ref = typeof body.ref === 'string' && /^r[0-9a-f]{10}$/.test(body.ref) ? body.ref : undefined
  const member = typeof body.member === 'string' ? body.member : undefined
  const r = await pendingOf(team, ref !== undefined ? { ref, member, mark: (info, entry) => cards.set(entry, info) } : undefined)
  stillHosted(ctx, team)
  // ⚠️ Only cards of members still here (one taken out during the reads is not the lead's to see / codex review)
  const names = new Set(team.members.map((m) => m.name))
  const mine = r.pending.filter((p) => typeof p === 'object' && p !== null && names.has(String((p as { member?: unknown }).member)))
  // ★ One card by its ref has the frame to itself (a question's options come with its input: agy review)
  const out = withinFrame(mine, ref !== undefined ? ONE_CARD_MAX_BYTES : PENDING_MAX_BYTES)
  // ★ Read by the lead: only a card asked by its ref that goes out whole in this frame (a stub or one left in `more` is
  //   not / codex review: one too big for the frame was answered from its notice's ref)
  for (const p of out.pending) {
    const info = cards.get(p as object)
    if (info) noteListed(team, info)
  }
  return out
}

/**
 * ⚠️ Within one tunnel frame: the rest is counted, never dropped silently (a list too big for a frame hid them all / codex).
 * ★ One card too big for what is left does not hide the smaller ones after it (a lead's view can be 24,000 characters
 *   since 2026-12-14): it is counted in `more`, and comes when the others are answered.
 */
export function withinFrame(cards: readonly unknown[], max = PENDING_MAX_BYTES): { pending: unknown[]; more?: number } {
  const out: unknown[] = []
  let bytes = 0
  for (const card of cards) {
    let p = card
    let b = Buffer.byteLength(JSON.stringify(p), 'utf8')
    // ⚠️ A card that never fits alone is sent as a stub the human answers (agy review: it waited in `more` forever,
    //    unseen by the lead). Never counted as read (`noteListed` marks only whole cards: the stub is a new object)
    if (b > max && typeof p === 'object' && p !== null) {
      const o = p as Record<string, unknown>
      p = { member: o.member, memberTool: o.memberTool, ref: o.ref, tool: o.tool, summary: '…', clipped: true, mayAnswer: false, why: 'clipped', ...(typeof o.at === 'string' ? { at: o.at } : {}) }
      b = Buffer.byteLength(JSON.stringify(p), 'utf8')
    }
    if (bytes + b > max) continue
    bytes += b
    out.push(p)
  }
  return { pending: out, ...(out.length < cards.length ? { more: cards.length - out.length } : {}) }
}

/** ★ After an await: the team is still hosted for this peer (and the member still in it) */
function stillHosted(ctx: Ctx, team: Team, member?: { sessionId: string }): void {
  if (teamById(team.id) !== team || !peerLed(team) || team.leader.peer !== ctx.identity.deviceId || (member && !team.members.some((m) => m.sessionId === member.sessionId))) {
    throw new HttpError(409, t('この PC はもうそのメンバーを預かっていません', 'This PC no longer hosts that member.'))
  }
}

export async function peerApprove(ctx: Ctx): Promise<unknown> {
  const body = await readJsonBody<PeerBody & ApproveBody>(ctx.req)
  const team = hosted(ctx, body)
  const member = hostedMember(team, body.member)
  // ★ Only that member's cards (the lead named it; another member's card with the same ref is not this one)
  const answer: ApproveBody = { ref: body.ref, behavior: body.behavior, choices: body.choices, feedback: body.feedback }
  return approveOn(team, answer, teamActor(team), member.sessionId)
}

export async function peerRemove(ctx: Ctx): Promise<unknown> {
  const body = await readJsonBody<PeerBody>(ctx.req)
  const team = hosted(ctx, body)
  const member = hostedMember(team, body.member)
  quietly(() => removeMember(member.sessionId))
  console.log(`[team] member removed by the lead on ${team.leader.machine} team=${team.id} ${member.name}`)
  changed()
  return { ok: true }
}

export async function peerEnd(ctx: Ctx): Promise<unknown> {
  const body = await readJsonBody<PeerBody>(ctx.req)
  const team = hosted(ctx, body)
  quietly(() => endTeam(team, `ended on the lead’s PC (${team.leader.machine})`))
  return { ok: true }
}

/** ★ `state`: the members still hosted here (and, for `status`, how each is) */
export async function peerState(ctx: Ctx): Promise<unknown> {
  const body = await readJsonBody<PeerBody & { detail?: unknown; roster?: unknown }>(ctx.req)
  const team = hosted(ctx, body)
  // ★ The lead's PC says which of its members are here: one it no longer lists has been taken out there (its `remove`
  //   was lost) ⇒ taken out here too, quietly (codex review). Just joined ones are spared (the lead's PC may not list
  //   them yet).
  if (Array.isArray(body.roster)) {
    pruneToRoster(team, body.roster)
    if (teamById(team.id) !== team) throw new HttpError(404, t('この PC はそのチームを預かっていません', 'This PC does not host that team.'))
  }
  if (body.detail !== true) return { members: team.members.map((m) => m.name) }
  const rows = ((await statusOf(team)) as { members: { name?: unknown }[] }).members
  // ⚠️ After the reads: still hosted, and only members still here (agy review)
  stillHosted(ctx, team)
  const names = team.members.map((m) => m.name)
  return { members: names, rows: rows.filter((r) => names.includes(String(r.name))) }
}

// ── Between agents: the lead's PC's side (asked by a member PC) ──────────────────────────────────────────────────

/** ★ The team led here that has members on the asking peer, from this run — or 404 */
function leading(ctx: Ctx, body: PeerBody): Team {
  const fp = ctx.identity.deviceId
  peerSeen(fp)
  const id = str(body.team)
  const team = id ? teamById(id) : undefined
  if (!team || peerLed(team) || body.boot !== BOOT_ID || !remotePeers(team).includes(fp)) {
    throw new HttpError(404, t('この PC はそのチームを率いていません', 'This PC does not lead that team.'))
  }
  return team
}

/** ★ `tell`: news for the lead from its members on the asking PC (a report, a card, a limit) */
export async function peerTellRoute(ctx: Ctx): Promise<unknown> {
  const body = await readJsonBody<PeerBody & { text?: unknown; waitForStopped?: unknown; report?: unknown }>(ctx.req)
  const team = leading(ctx, body)
  const text = typeof body.text === 'string' ? body.text : ''
  if (!text || text.length > 200_000) throw new HttpError(400, t('本文がありません', 'No text.'))
  // ★ A member's report names its member (`report`): told only while that member of the asking PC is still in this team,
  //   checked again right before the write (the lead's usage line may be read first / codex · agy r1–r5: a report from a
  //   member removed meanwhile reached the lead). Not told ⇒ that PC rings its phone. Other notices: this team only.
  const fp = ctx.identity.deviceId
  const report = typeof body.report === 'string' && body.report.length <= 64 ? body.report : undefined
  const still = (): boolean =>
    teamById(team.id) === team && (report === undefined || (team.remote ?? []).some((m) => m.name === report && m.peer === fp))
  // ★ Only a member's report gets the lead's own usage line (never a card or a limit stop / docs/TEAM.md §13)
  // ★★ Never in the other PC's own voice: fenced as data under a header written here (2026-12-08 security review)
  const machine = (team.remote ?? []).find((m) => m.peer === fp)?.machine ?? '?'
  const ok = await tellLeader(team, fromPeerPC(machine, text), still, { waitForStopped: body.waitForStopped === true, usage: report !== undefined })
  return { ok }
}

/** ★ `left`: a member on the asking PC left there (its session ended, it was taken out on that PC) */
export async function peerLeft(ctx: Ctx): Promise<unknown> {
  const body = await readJsonBody<PeerBody>(ctx.req)
  const name = str(body.member)
  const teamId = str(body.team)
  // ★ Before the team is looked up: it may not exist yet, or not have this member yet (`noteLeftEarly`)
  if (name && teamId && ctx.identity.deviceId) noteLeftEarly(teamId, ctx.identity.deviceId, name)
  const team = leading(ctx, body)
  const m = (team.remote ?? []).find((x) => x.name === name && x.peer === ctx.identity.deviceId)
  if (m) remoteLeft(team, [m], 'その PC で外れた（セッションが終わった・その PC で外された）', 'it left on that PC (its session ended, or it was taken out there)')
  return { ok: true }
}

/** ★ `alive`: is this team still led here, by this run, with members on the asking PC? */
export async function peerAliveRoute(ctx: Ctx): Promise<unknown> {
  const body = await readJsonBody<PeerBody>(ctx.req)
  try {
    const team = leading(ctx, body)
    // ★ With the roster of its members on the asking PC: B drops those taken out here even when our own words to it
    //   cannot get through (a one-way outage / codex review)
    return { live: true, roster: (team.remote ?? []).filter((m) => m.peer === ctx.identity.deviceId).map((m) => m.name) }
  } catch {
    return { live: false }
  }
}
