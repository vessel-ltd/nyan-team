// ★★ Make a team on one screen of the phone (2027-01-02 / docs/TEAM.md §12.8)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AgentFeature, SessionSummary } from '../../../shared/types.ts'
import type { PeerInviteBody, TeamCreateBody } from '../transport/index.ts'
import { teamMenu } from './team.ts'
import { canRetry, makeTeam, pickable, pickedOn, teamPcs, tickKey, type TeamPc, type TeamPcInput } from './teamCreate.ts'

const F: AgentFeature[] = ['team-controls', 'team-peer', 'team-create']
const row = (sessionId: string, over: Partial<SessionSummary> = {}): SessionSummary => ({ sessionId, live: true, title: sessionId, account: '.claude', project: 'p', ...over }) as SessionSummary
const quiet = { peerInvite: async () => ({ invite: 'x' }), peerInviteCancel: async () => ({ ok: true }) }
const pc = (id: string, over: Partial<TeamPcInput> = {}): TeamPcInput => ({
  endpointId: id,
  label: `label-${id}`,
  machine: `pc-${id}`,
  relay: { url: 'wss://relay.example.com', agentPublicKey: `K${id}` },
  features: F,
  sessions: [row(`${id}1`)],
  transport: quiet,
  ...over,
})
const view = (pcs: TeamPc[]) => pcs.map((p) => [p.machine, p.why ?? p.sessions.map((s) => s.sessionId).join(',')])

test('★ the menu: one item where the agent has `team-create`; an older agent keeps its two', () => {
  const s = row('s1', { sendRoute: 'keys' })
  assert.deepEqual(teamMenu(s, F, true, true).map((i) => i.kind), ['make'])
  assert.deepEqual(teamMenu(s, F, true, false).map((i) => i.kind), ['make'], 'with no other PC too')
  assert.deepEqual(teamMenu(s, ['team-controls', 'team-peer', 'team-peer-create'], true, true).map((i) => i.kind), ['create', 'create-peer'])
  assert.deepEqual(teamMenu(s, F, false, true), [])
  assert.deepEqual(teamMenu(row('s1', { team: { id: '1f0f291e', role: 'lead' } }), F, true, true).map((i) => i.kind), ['add-peer', 'disband'])
})

test('★ who can be picked: running, in no team, not the lead, reachable, in one place', () => {
  const list = [
    row('lead'),
    row('a'),
    row('ended', { live: false }),
    row('in', { team: { id: 'x', role: 'member' } }),
    row('agy-ok', { tool: 'agy', sendRoute: 'keys' }),
    row('agy-no', { tool: 'agy', sendRoute: 'inbox' }),
    row('agy-two', { tool: 'agy', sendRoute: 'keys', agyShared: true }),
    row('cx', { tool: 'codex' }),
    row('dup'),
    row('dup', { account: '.claude-r' }),
  ]
  assert.deepEqual(pickable(list, 'lead').map((s) => s.sessionId), ['a', 'agy-ok', 'cx'])
})

test('★★ every PC is shown, the lead’s first, with why nothing can be picked on it', () => {
  const all = [
    pc('b'),
    pc('a', { sessions: [row('lead'), row('a1')] }),
    pc('a-old', { relay: { url: 'wss://relay.example.com', agentPublicKey: 'Ka' } }),
    pc('c', { error: 'x', offline: true }),
    pc('d', { error: 'HTTP 500' }),
    { ...pc('e'), machine: undefined },
    pc('f', { relay: undefined }),
    pc('g', { features: ['team-controls'] }),
    pc('h', { sessions: [] }),
  ]
  const got = teamPcs('a', 'lead', all)
  assert.deepEqual(view(got), [['pc-a', 'a1'], ['pc-b', 'b1'], ['pc-c', 'offline'], ['pc-d', 'error'], ['label-e', 'loading'], ['pc-f', 'no-relay'], ['pc-g', 'no-relay'], ['pc-h', 'none']])
  assert.deepEqual(got.map((p) => p.here), [true, false, false, false, false, false, false, false])
  assert.deepEqual(got.filter((p) => canRetry(p.why)).map((p) => p.machine), ['pc-c', 'pc-d'], 'trying again is offered only where it can help')
  // ★ The lead's PC without a relay: its own sessions still, no others
  assert.deepEqual(view(teamPcs('a', 'lead', [pc('a', { relay: undefined, sessions: [row('a1')] }), pc('b'), pc('c', { error: 'x', offline: true })])), [['pc-a', 'a1'], ['pc-b', 'here-no-relay'], ['pc-c', 'offline']])
  assert.deepEqual(teamPcs('zz', 'lead', all), [])
  // ★ Another PC saved twice is one PC: the entry that answers
  const twin = (id: string, over: Partial<TeamPcInput> = {}) => pc(id, { relay: { url: 'wss://relay.example.com', agentPublicKey: 'Kb' }, ...over })
  const down = { error: 'x', offline: true }
  const second = (b: Partial<TeamPcInput>, b2: Partial<TeamPcInput>) => {
    const all = teamPcs('a', 'lead', [pc('a'), twin('b', { sessions: [row('b1')], ...b }), twin('b2', { sessions: [row('b1')], ...b2 })])
    assert.equal(all.length, 2)
    return all[1]!
  }
  for (const [b, b2, why] of [[{}, {}, undefined], [down, {}, undefined], [{}, down, undefined], [down, down, 'offline']] as const) {
    const one = second(b, b2)
    // ★ The ticks stay when the other entry answers; both entries are read again
    assert.deepEqual([one.endpointId, one.entries, one.why], ['b', ['b', 'b2'], why])
    assert.equal(pickedOn([one], new Set([tickKey('b', 'b1')])).length, why ? 0 : 1)
  }
})

test('★★ a session that appears keeps the ticks; a tick whose session or PC is gone is not sent, and comes back with it', () => {
  const ticks = new Set([tickKey('a', 'a1'), tickKey('b', 'b1')])
  const names = (all: TeamPcInput[]) => pickedOn(teamPcs('a', 'lead', all), ticks).map((p) => [p.pc.machine, p.sessions])
  assert.deepEqual(names([pc('a'), pc('b')]), [['pc-a', ['a1']], ['pc-b', ['b1']]])
  assert.deepEqual(names([pc('a', { sessions: [row('new'), row('a1')] }), pc('b')]), [['pc-a', ['a1']], ['pc-b', ['b1']]])
  assert.deepEqual(names([pc('a'), pc('b', { error: 'x', offline: true })]), [['pc-a', ['a1']]])
  assert.deepEqual(names([pc('a', { sessions: [row('a1', { team: { id: 'x', role: 'member' } })] }), pc('b')]), [['pc-b', ['b1']]])
  // ⚠️ The same session id on two PCs is two sessions
  assert.deepEqual(names([pc('a', { sessions: [row('a1'), row('b1')] }), pc('b')]), [['pc-a', ['a1']], ['pc-b', ['b1']]])
})

function world(o: { refuse?: string; create?: Error } = {}) {
  const calls: string[] = []
  const invites: PeerInviteBody[] = []
  const made: TeamCreateBody[] = []
  const transport = (id: string) => ({
    peerInvite: async (b: PeerInviteBody) => {
      invites.push(b)
      calls.push(`invite ${id}`)
      if (o.refuse === id) throw new Error('no')
      return { invite: `inv-${id}` }
    },
    peerInviteCancel: async (i: string) => (calls.push(`cancel ${i}`), { ok: true }),
  })
  const pcs = teamPcs('a', 'lead', [pc('a'), pc('b', { transport: transport('b') }), pc('c', { transport: transport('c') })])
  const lead = {
    sessionId: 'lead',
    pc: { key: 'Ka', relay: 'wss://relay.example.com', machine: 'pc-a' },
    transport: {
      teamCreate: async (sid: string, b: TeamCreateBody) => {
        made.push(b)
        calls.push(`create ${sid}`)
        if (o.create) throw o.create
        return { ok: true, members: ['m1', 'm2', 'm3'], told: true }
      },
    },
  }
  const picks = (...ids: string[]) => pickedOn(pcs, new Set(ids.map((s) => tickKey(s[0]!, s))))
  return { calls, invites, made, lead, picks }
}
const tick = (): Promise<void> => new Promise((r) => setImmediate(r))

test('★★ invites first, then one request to the lead’s PC; the choice goes to each PC for its own members', async () => {
  const w = world()
  assert.deepEqual(await makeTeam({ lead: w.lead, picks: w.picks('a1', 'b1', 'c1'), approvals: '3h' }), { ok: true, members: ['m1', 'm2', 'm3'], told: true })
  assert.deepEqual(w.calls, ['invite b', 'invite c', 'create lead'])
  const body = w.made[0]!
  assert.match(body.team, /^[0-9a-f]{8}$/)
  assert.deepEqual(w.invites.map((i) => [i.team, i.lead.key, i.sessions, i.approvals]), [[body.team, 'Ka', ['b1'], '3h'], [body.team, 'Ka', ['c1'], '3h']])
  assert.deepEqual([body.members, body.approvals, body.peers?.map((p) => [p.peer.key, p.invite, p.sessions])], [['a1'], '3h', [['Kb', 'inv-b', ['b1']], ['Kc', 'inv-c', ['c1']]]])
  await makeTeam({ lead: w.lead, picks: w.picks('b1'), approvals: '24h' })
  assert.deepEqual([w.made[1]!.members, 'approvals' in w.made[1]!], [[], false], 'nobody here ⇒ no choice sent here (the lead’s PC has no say over there)')
  assert.notEqual(w.made[1]!.team, body.team, 'a new id for every try')
  const { pc: _, ...noLink } = w.lead
  assert.ok((await makeTeam({ lead: noLink, picks: w.picks('a1') })).ok, 'only this PC: no relay needed')
  assert.ok(!('peers' in w.made[2]!))
  assert.equal((await makeTeam({ lead: noLink, picks: w.picks('b1') })).ok, false)
})

test('★★ a PC refuses the invite, or the lead’s PC makes no team: every invite is cancelled and the reason is shown', async () => {
  const w = world({ refuse: 'c' })
  const r = await makeTeam({ lead: w.lead, picks: w.picks('a1', 'b1', 'c1') })
  await tick()
  assert.deepEqual(r, { ok: false, reason: 'pc-c: no' })
  assert.deepEqual(w.calls, ['invite b', 'invite c', 'cancel inv-b'], 'the lead’s PC is not asked')
  const x = world({ create: new Error('pc-b: cannot') })
  assert.deepEqual(await makeTeam({ lead: x.lead, picks: x.picks('b1', 'c1') }), { ok: false, reason: 'pc-b: cannot' })
  await tick()
  assert.deepEqual(x.calls, ['invite b', 'invite c', 'create lead', 'cancel inv-b', 'cancel inv-c'])
  assert.equal((await makeTeam({ lead: x.lead, picks: [] })).ok, false)
})
