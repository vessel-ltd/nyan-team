// ★★ A team made from the phone for a session in no team, with members on another PC (2026-12-31 / docs/TEAM.md §12.7):
//    the lead's PC (A) for real — a Claude session of its own (this process) and its inbox — against a fake line to B.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import { exportPublicKey, generateDeviceKey, toBase64Url } from '../../shared/crypto.ts'
import { aliveProcStartFreshSync } from './claude/sessionIndex.ts'
import { config, configProblem, loadConfig } from './config.ts'
import { loadAgentKey, resetAgentKey } from './deviceKey.ts'
import { HttpError, type Ctx } from './router.ts'
import { markTeam } from './routes/sessions.ts'
import { bindLead } from './routes/team.ts'
import { phoneTeamPeers } from './routes/teamPeer.ts'
import { allTeams, createTeam, createTeamFromPhone, leadTaken, MAX_TEAM_MEMBERS, nextMemberNames, resetTeamsForTest, teamById, teamLedBy, type RemoteMember } from './team.ts'
import { codexLeadQueued, endTeam, flushCodexLead, resetCodexLeadQueuesForTest, setCodexLeadDepsForTest, teamDeps } from './teamHooks.ts'
import { endPeerLinksSetUpBy, resetJoinedForTest } from './teamPeerFlow.ts'
import { BOOT_ID, peerGrant, peerOf, resetPeersForTest, setPeerSendForTest, type PeerRequest } from './teamPeer.ts'
import type { SessionSummary } from '../../shared/types.ts'

const root = mkdtempSync(join(tmpdir(), 'nr-tpc-'))
const DIR = join(root, '.claude-r')
const ME = process.pid
const START = String(aliveProcStartFreshSync(ME))
const LEAD = '11111111-2222-4333-8444-555555555555'
const OTHER = '99999999-2222-4333-8444-555555555555'
const INBOX = join(root, 'l.sock')
const ID = '0a1b2c3d'
const prevState = process.env['NYAN_REMOTE_STATE_DIR']
let inbox: Server
const heard: string[] = []
let peer: { key: string; relay: string; machine: string }
let fp: string

/** The index entry of the lead's process: which session it is on */
function onSession(sessionId: string): void {
  writeFileSync(join(DIR, 'sessions', `${ME}.json`), JSON.stringify({ pid: ME, sessionId, procStart: START, status: 'idle', messagingSocketPath: INBOX }))
}

before(async () => {
  mkdirSync(join(DIR, 'sessions'), { recursive: true })
  mkdirSync(join(DIR, 'projects', '-home-user-app'), { recursive: true })
  for (const id of [LEAD, OTHER]) {
    writeFileSync(
      join(DIR, 'projects', '-home-user-app', `${id}.jsonl`),
      `${JSON.stringify({ type: 'user', sessionId: id, cwd: '/home/user/app', timestamp: new Date().toISOString(), message: { role: 'user', content: 'hello' } })}\n`,
    )
  }
  const state = join(root, 'state')
  mkdirSync(state)
  chmodSync(state, 0o700)
  // ⚠️⚠️ `hookToken` is required: without it the config is "corrupt" and `discoverConfigDirs` looks at the real ~/.claude*
  writeFileSync(join(state, 'config.json'), JSON.stringify({ allowedLogins: ['test@example.com'], configDirs: [DIR], hookToken: 'x'.repeat(40) }))
  process.env['NYAN_REMOTE_STATE_DIR'] = state
  resetAgentKey()
  await loadConfig()
  await loadAgentKey()
  assert.equal(configProblem(), null)
  assert.deepEqual(config().configDirs, [DIR], '⚠️ looking at the real profiles')
  inbox = createServer((s) => {
    s.setEncoding('utf8')
    s.on('data', (d: string) => heard.push(d))
  })
  await new Promise<void>((r) => inbox.listen(INBOX, r))
  const pair = await generateDeviceKey()
  peer = { key: toBase64Url(await exportPublicKey(pair.publicKey)), relay: 'wss://relay.example.com', machine: 'pc-b' }
  fp = (await peerOf(peer))!.fp
})

beforeEach(() => onSession(LEAD))

afterEach(() => {
  resetTeamsForTest()
  resetPeersForTest()
  resetJoinedForTest()
  heard.length = 0
})

after(() => {
  inbox.close()
  resetAgentKey()
  if (prevState === undefined) delete process.env['NYAN_REMOTE_STATE_DIR']
  else process.env['NYAN_REMOTE_STATE_DIR'] = prevState
  rmSync(root, { recursive: true, force: true })
})

const press = (over: Record<string, unknown> = {}, session = LEAD): Promise<unknown> => {
  const body = { team: ID, peer, invite: 'inv-1', sessions: ['b1', 'b2'], create: true, ...over }
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { 'content-type': 'application/json' } })
  return phoneTeamPeers({ params: { id: session }, req, identity: { login: 'device:phone-1', deviceId: 'phone-1', via: 'device' } } as unknown as Ctx)
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (e) {
    return e instanceof HttpError ? e.status : 500
  }
}

/** B: records what it is asked; `join` answers with members under the names it was given (or what the test says) */
function b(join?: (r: PeerRequest) => { status: number; body?: unknown }): PeerRequest[] {
  const sent: PeerRequest[] = []
  setPeerSendForTest(async (_g, r) => {
    sent.push(r)
    if (r.path !== '/peer/team/join') return { status: 200, body: { ok: true } }
    if (join) return join(r)
    return joined(r)
  })
  return sent
}
const joined = (r: PeerRequest) => ({
  status: 200,
  body: { members: (r.body!['names'] as string[]).map((name, i) => ({ name, sessionId: `b${i + 1}`, tool: i === 0 ? 'claude' : 'codex', account: '.claude-s', title: `title ${i + 1}` })) },
})
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 60))

test('★★ the session becomes the lead of a team whose members are all on the other PC — made only once that PC took them in', async () => {
  let duringJoin: number | undefined
  const sent = b((r) => {
    duringJoin = allTeams().length
    return joined(r)
  })
  const out = (await press()) as { members: string[]; told: boolean }
  assert.deepEqual([out.members, out.told], [['m1', 'm2'], true])
  assert.equal(duringJoin, 0, '⚠️ a team without a member existed while the other PC was asked')
  const join0 = sent.find((r) => r.path === '/peer/team/join')!
  assert.equal(join0.body!['team'], ID)
  assert.equal(join0.body!['boot'], BOOT_ID)
  const tm = teamById(ID)!
  assert.deepEqual([tm.members.length, tm.remote!.map((m) => `${m.name} ${m.tool} @ ${m.machine}`)], [0, ['m1 claude @ pc-b', 'm2 codex @ pc-b']])
  assert.equal(tm.approvals, undefined, 'nothing is delegated on this PC (the members’ PC holds that choice)')
  assert.deepEqual(nextMemberNames(tm, 1), ['m3'])
  // ★ The CLI in that session acts as this lead at once
  const led = teamLedBy(LEAD, ME, teamDeps())
  assert.ok(led.ok && led.team === tm)
  assert.deepEqual(markTeam([{ sessionId: LEAD } as SessionSummary])[0]!.team, { id: ID, role: 'lead', remoteOn: ['pc-b'] })
  // ★ The lead never ran the skill: its notice says where the rules are, and to wait
  await settle()
  const notice = heard.join('')
  assert.match(notice, /nyan-team/)
  assert.match(notice, /\/nyan-team/)
  assert.match(notice, /m1/)
  assert.match(notice, /title 1/)
  assert.match(notice, /Send the members nothing until the human asks|人から頼まれるまで/)
  assert.ok(peerGrant(fp), 'the link stays while the team lasts')
  // ★ Ends like any team across PCs
  sent.length = 0
  endTeam(tm, 'test')
  await settle()
  assert.deepEqual(sent.map((r) => r.path), ['/peer/team/end'])
  assert.equal(peerGrant(fp), undefined)
})

test('★★ the other PC refuses or cannot be reached: no team, the lead hears nothing, the link is let go', async () => {
  b(() => ({ status: 409, body: { error: 'one is in a team' } }))
  assert.equal(await status(press()), 409)
  await settle()
  assert.deepEqual([allTeams().length, heard.length, peerGrant(fp)], [0, 0, undefined])

  const sent: PeerRequest[] = []
  setPeerSendForTest(async (_g, r) => {
    sent.push(r)
    if (r.path === '/peer/team/join') throw new Error('timeout')
    return { status: 200, body: { ok: true } }
  })
  assert.equal(await status(press()), 503)
  await settle()
  assert.deepEqual(sent.map((r) => [r.path, r.body!['member'], r.body!['team']]), [['/peer/team/join', undefined, ID], ['/peer/team/remove', 'm1', ID], ['/peer/team/remove', 'm2', ID]], 'its answer may be lost after it took them in')
  assert.deepEqual([allTeams().length, heard.length, peerGrant(fp)], [0, 0, undefined])
})

test('★★ a session already in a team, or not running here, is refused before the other PC is asked', async () => {
  const sent = b()
  const lead = { sessionId: LEAD, account: '.claude-r', configDir: DIR, pid: ME, procStart: START }
  const made = createTeam(lead, [{ sessionId: 'codex-0123456789abcdef-m', tool: 'codex', account: '.codex' }], undefined)
  assert.ok(made.ok)
  assert.equal(await status(press()), 409, 'it leads one')
  assert.equal(await status(press({ create: undefined })), 409, 'without `create`: an add to the team it was pressed on (another id)')
  resetTeamsForTest()
  assert.ok(createTeam({ tool: 'codex', sessionId: 'codex-0123456789abcdef-l', account: '.codex' }, [{ sessionId: LEAD, tool: 'claude', account: '.claude-r' }], undefined).ok)
  assert.equal(await status(press()), 409, 'it is a member of one')
  resetTeamsForTest()
  assert.equal(await status(press({}, OTHER)), 404, 'not running')
  assert.equal(await status(press({ create: undefined })), 404, 'no team to add to')
  assert.deepEqual([sent.length, allTeams().length, peerGrant(fp)], [0, 0, undefined])
})

test('⚠️ the request’s shape: the id is 8 hex digits, `create` a boolean', async () => {
  const sent = b()
  for (const team of ['x', '0A1B2C3D', '../../etc', '0a1b2c3d4']) assert.equal(await status(press({ team })), 400, team)
  for (const create of ['true', 1, null, {}]) assert.equal(await status(press({ create })), 400, JSON.stringify(create))
  assert.equal(await status(press({ sessions: [] })), 400)
  assert.equal(sent.length, 0)
})

test('★★ what changed while the other PC answered is seen: no team, and that PC lets the members go', async () => {
  const lets = (sent: PeerRequest[]): unknown[] => sent.filter((r) => r.path === '/peer/team/remove').map((r) => r.body!['member'])
  // the session moved on (`/clear`: the same process, another session)
  let sent = b((r) => {
    onSession(OTHER)
    return joined(r)
  })
  assert.equal(await status(press()), 409)
  assert.deepEqual([allTeams().length, lets(sent)], [0, ['m1', 'm2']])
  onSession(LEAD)
  // the session made a team of its own on the PC
  const lead = { sessionId: LEAD, account: '.claude-r', configDir: DIR, pid: ME, procStart: START }
  sent = b((r) => {
    assert.ok(createTeam(lead, [{ sessionId: 'codex-0123456789abcdef-m', tool: 'codex', account: '.codex' }], undefined).ok)
    return joined(r)
  })
  assert.equal(await status(press()), 409)
  assert.deepEqual([allTeams().length, teamById(ID), lets(sent)], [1, undefined, ['m1', 'm2']], 'its own team stays; ours is not made')
  resetTeamsForTest()
  // the answer lists fewer members than asked for
  sent = b((r) => ({ status: 200, body: { members: (joined(r).body.members as unknown[]).slice(1) } }))
  assert.equal(await status(press()), 409)
  await settle()
  assert.deepEqual([allTeams().length, lets(sent), heard.length, peerGrant(fp)], [0, ['m1', 'm2'], 0, undefined])
})

test('★ two presses at once for one session: one team, the other’s members are let go', async () => {
  const sent = b()
  const r = await Promise.all([status(press()), status(press({ team: 'ffffffff' }))])
  assert.deepEqual([...r].sort(), [200, 409])
  assert.equal(allTeams().length, 1)
  const kept = allTeams()[0]!.id
  assert.ok(sent.filter((x) => x.path === '/peer/team/remove').every((x) => x.body!['team'] !== kept), 'the team that was made keeps its members')
  assert.ok(peerGrant(fp))
})

test('★ revoking the phone that made it ends it (its members go, the last one ends the team)', async () => {
  b()
  assert.equal(await status(press()), 200)
  assert.deepEqual(endPeerLinksSetUpBy('phone-1'), { invites: 0, members: 2 })
  assert.equal(allTeams().length, 0)
})

test('★★ bindLead: the CLI names its own process (another one is refused); a phone gets the one process that has the session', async () => {
  const dirs = [{ account: '.claude-r', dir: DIR }] as Parameters<typeof bindLead>[2]
  assert.equal(await status(bindLead(LEAD, ME + 1, dirs)), 409, 'the CLI runs under another process')
  for (const pid of [ME, undefined]) {
    const bound = await bindLead(LEAD, pid, dirs)
    assert.deepEqual(bound.leader('.claude-r'), { sessionId: LEAD, account: '.claude-r', pid: ME, procStart: START, configDir: DIR })
    assert.equal(bound.still(), true)
  }
  // open in two places: which one would lead cannot be told
  mkdirSync(join(root, 'two', 'sessions'), { recursive: true })
  writeFileSync(join(root, 'two', 'sessions', `${ME}.json`), JSON.stringify({ pid: ME, sessionId: LEAD, procStart: START, messagingSocketPath: INBOX }))
  assert.equal(await status(bindLead(LEAD, undefined, [...dirs, { account: 'two', dir: join(root, 'two') }] as typeof dirs)), 409)
})

test('★ the notice waiting for a busy Codex lead is dropped when the team was disbanded meanwhile (codex review)', async () => {
  const thread = 'cx-01a21b76-a407-7fb2-ad45-77ed7bf38329'
  const sent: string[] = []
  let busy = true
  setCodexLeadDepsForTest({ listed: () => true, send: async (_id, text) => (busy ? { ok: false, reason: 'busy' } : (sent.push(text), { ok: true })) })
  try {
    for (const disband of [false, true]) {
      busy = true
      sent.length = 0
      const made = createTeam({ tool: 'codex', sessionId: thread, account: '.codex' }, [{ sessionId: 'local-1', tool: 'claude', account: '.claude-r', pid: 1, procStart: 'x' }], undefined)
      assert.ok(made.ok)
      b()
      const out = (await press({ team: made.team.id, create: undefined, sessions: ['b1'] }, thread)) as { told: boolean }
      assert.equal(out.told, true)
      assert.equal(codexLeadQueued(made.team).length, 1)
      if (disband) endTeam(made.team, 'test')
      busy = false
      await flushCodexLead(made.team)
      assert.equal(sent.length, disband ? 0 : 1)
      resetTeamsForTest()
    }
  } finally {
    setCodexLeadDepsForTest(undefined)
    resetCodexLeadQueuesForTest()
  }
})

test('★ createTeamFromPhone keeps the rules of every team', () => {
  const leader = { tool: 'codex' as const, sessionId: 'codex-0123456789abcdef-l', account: '.codex' }
  const m = (name: string): RemoteMember => ({ name, sessionId: `s-${name}`, tool: 'claude', account: '.claude', peer: 'f', machine: 'pc-b' })
  const many = Array.from({ length: MAX_TEAM_MEMBERS + 1 }, (_, i) => m(`m${i + 1}`))
  assert.deepEqual(createTeamFromPhone(leader, ID, undefined, []), { ok: false, reason: 'no-members' })
  assert.deepEqual(createTeamFromPhone(leader, ID, undefined, many), { ok: false, reason: 'too-many' })
  assert.deepEqual(createTeamFromPhone(leader, ID, undefined, [m('m1'), m('m1')]), { ok: false, reason: 'duplicate-member' })
  assert.equal(leadTaken(leader.sessionId), undefined)
  assert.ok(createTeamFromPhone(leader, ID, undefined, [m('m1')]).ok)
  assert.equal(leadTaken(leader.sessionId), 'already-leading')
  assert.deepEqual(createTeamFromPhone(leader, 'eeeeeeee', undefined, [m('m1')]), { ok: false, reason: 'already-leading' })
  assert.deepEqual(createTeamFromPhone({ ...leader, sessionId: 'codex-0123456789abcdef-k' }, ID, undefined, [m('m1')]), { ok: false, reason: 'duplicate-member' }, 'an id in use')
  assert.equal(allTeams().length, 1)
})
