// Checks auto-approve mode **through the actual endpoint and hook path**.
//
// ⚠️⚠️ Unit tests of `shouldAutoApprove` (`agent/src/autoApprove.test.ts`) are not enough.
//    "The decision is right but not wired in" and "auto-allow **after** raising the marker (= only the notification fires)"
//    both stay green in unit tests (VERIFY.md "false green").
//
// ★★ Mutations explicitly targeted here:
//   ① remove the auto-approve branch from `permissionRequest` (it stops even when on)
//   ② move the branch **after** `waitForDecision` (the marker is raised and the notification fires before allowing)
//   ③ change `decisionResponse({behavior:'allow'})` to `{}` (defers to the PC = has no effect)
//   ④ auto-allow even choice questions and plan approvals
//   ⑤ skip cleaning up the "要対応" (needs attention) label
//   ⑥ the endpoint does not treat `on` as a boolean (turns `'false'` into "on")
//   ⑦ do not add the list marker
//   ⑧ ★ **hide the marker based on `live`** (codex 2026-09-07, high #3. Just failing to read the index
//      makes it `live:false`, but the allow decision does not look at the index, so **it keeps passing** =
//      "it passes, yet the banner and the off button disappear")

import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import type { SessionSummary } from '../../../shared/types.ts'
import { autoApproveFor, resetAutoApprove, setAutoApprove, setAutoApproveProcCheckForTest } from '../autoApprove.ts'
import { hooksFor, noteHook } from '../claude/hookState.ts'
import { listPending, pendingWithMeta, resetPending, waitForDecision } from '../permission.ts'
import type { Identity } from '../auth.ts'
import { HttpError, type Ctx } from '../router.ts'
import { sessionAutoApprove, setClaudeProcLookupForTest } from './autoApprove.ts'
import type { Socket } from 'node:net'
import { loadConfig } from '../config.ts'
import { answerPermission, buildPermissionInfo, finishSignIn, permissionAnswer, permissionRequest, permissions } from './permission.ts'
import { hook } from './hook.ts'
import { markAutoApprove } from './sessions.ts'
import { askCodexQuestion } from '../codex/cards.ts'
import type { CodexQuestion } from '../codex/questions.ts'

const SESSION = '960cbcc3-0c6e-435d-b024-1867c146dfa8'
const TRANSCRIPT = `/home/x/.claude-r/projects/-home-x-proj/${SESSION}.jsonl`

/** ★ The made-up Claude process that "runs" in these tests (`withState`) */
const RUNNING = { pid: 4242, procStart: 'S' }

const SRC = fileURLToPath(new URL('./permission.ts', import.meta.url))

async function withState(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'nyan-remote-aaroute-'))
  const prev = process.env['NYAN_REMOTE_STATE_DIR']
  process.env['NYAN_REMOTE_STATE_DIR'] = dir
  resetAutoApprove()
  resetPending()
  // ★ No config is loaded here: the session's Claude process is a made-up one that "runs"
  setClaudeProcLookupForTest(async () => RUNNING)
  setAutoApproveProcCheckForTest((pid) => (pid === 4242 ? 'S' : null))
  t.after(async () => {
    setClaudeProcLookupForTest()
    setAutoApproveProcCheckForTest(undefined)
    resetAutoApprove()
    resetPending()
    if (prev === undefined) delete process.env['NYAN_REMOTE_STATE_DIR']
    else process.env['NYAN_REMOTE_STATE_DIR'] = prev
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

/** A Ctx that mimics a hook call. ★ `close` simulates "the connection dropped" */
function hookCtx(payload: Record<string, unknown>): { ctx: Ctx; close: () => void } {
  const req = Readable.from([
    Buffer.from(JSON.stringify(payload), 'utf8'),
  ]) as unknown as IncomingMessage
  Object.assign(req, { headers: { 'content-type': 'application/json' } })
  const res = { once: () => undefined } as unknown as ServerResponse
  return {
    ctx: {
      req,
      res,
      url: new URL('http://agent/permission'),
      params: {},
      identity: { login: 'test@example.com', deviceId: '100.0.0.1', via: 'dev' },
    },
    close: () => req.emit('close'),
  }
}

/**
 * ★★ **Always put a deadline on waiting for a return.**
 *
 * ⚠️⚠️ With a mutation that disables auto-approve (removing the branch, etc.), the hook is designed to **wait 24 hours**,
 *    so `await permissionRequest(...)` **never returns and the test hangs** (= the mutation does not "fail" but
 *    "never finishes", so mutation testing itself stalls. Actually hit on 2026-09-07).
 */
async function settled(p: Promise<unknown>, ms = 500): Promise<unknown> {
  const stuck = Symbol('stuck')
  const out = await Promise.race([p, new Promise((r) => setTimeout(() => r(stuck), ms))])
  assert.notEqual(out, stuck, `⚠️ it waited (auto-approve is not working / ${ms}ms)`)
  return out
}

/**
 * ★★ Check "it is waiting" **by state** (do not wait with a fixed `setTimeout`).
 *
 * ⚠️⚠️ It used to be `await new Promise((r) => setTimeout(r, 20))`. The marker is registered
 *    after reading the body (a stream), so **under load from running tests in parallel** it
 *    missed the 20ms and **occasionally failed** (failed once in a full run on 2026-09-07 and could not be reproduced).
 *    ⇒ Drop the timing assumption and **wait until the condition holds** (fail if it never does).
 */
async function waitPending(count: number, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms
  for (;;) {
    if (listPending().length === count) return
    if (Date.now() > deadline) {
      assert.equal(listPending().length, count, `after waiting ${ms}ms the markers did not reach ${count}`)
      return
    }
    await new Promise((r) => setTimeout(r, 5))
  }
}

const bashPayload = {
  hook_event_name: 'PermissionRequest',
  tool_name: 'Bash',
  tool_input: { command: 'rm -rf /tmp/x' },
  transcript_path: TRANSCRIPT,
  session_id: SESSION,
  cwd: '/home/x/proj',
}

test('★★★ when on, a yes/no approval gets allow immediately (no marker raised either)', async (t) => {
  await withState(t)
  await setAutoApprove(SESSION, true, Date.now(), '3h', undefined, undefined, undefined, undefined, RUNNING)

  const { ctx } = hookCtx(bashPayload)
  // ① ③ Look at **the JSON the implementation returns** (not a test that passes a hand-built Decision)
  const out = await settled(permissionRequest(ctx))
  assert.deepEqual(out, {
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
  })
  // ② Not a single marker raised = neither the notification (`announce`) nor the silence timer ran
  assert.deepEqual(listPending(), [], 'a marker was raised (the shape where only the notification fires)')
})

test('★★★ the auto-approve branch comes before `waitForDecision` (so no notification fires)', async () => {
  // ② Swapping the order **returns the same value**, so the test above alone cannot kill it.
  //    ⚠️ Answering after raising the marker runs `announce`, and **a notification for an already-answered approval** fires
  const code = await readFile(SRC, 'utf8')
  const auto = code.indexOf('if (shouldAutoApprove(info))')
  const wait = code.indexOf('const waiting = waitForDecision(')
  assert.ok(auto > 0, 'no auto-approve branch')
  assert.ok(wait > 0, 'no call to waitForDecision')
  assert.ok(auto < wait, '⚠️⚠️ auto-approve comes after registering the marker (a notification fires)')
})

test('★★★ even when on, choice questions and plan approvals stop (deferred to the PC)', async (t) => {
  await withState(t)
  await setAutoApprove(SESSION, true, Date.now(), '3h', undefined, undefined, undefined, undefined, RUNNING)

  for (const [name, input] of [
    [
      'AskUserQuestion',
      { questions: [{ question: 'どれ？', options: [{ label: 'A' }, { label: 'B' }] }] },
    ],
    ['ExitPlanMode', { plan: 'これで進める' }],
    // ⚠️ A broken `AskUserQuestion` (no `interaction` can be built) is also stopped by name
    ['AskUserQuestion', { questions: 'こわれている' }],
  ] as const) {
    const { ctx, close } = hookCtx({ ...bashPayload, tool_name: name, tool_input: input })
    const p = permissionRequest(ctx)
    // ★ Waiting = a marker is raised (answerable from the phone)
    await waitPending(1)
    // When the connection drops, "no decision" = back to the PC's normal flow
    close()
    assert.deepEqual(await p, {}, `returns a decision for ${name}`)
    resetPending()
  }
})

test('★★ a session that is off waits as before', async (t) => {
  await withState(t)
  // The one turned on is a **different** session (confirming per-session scope through the path)
  await setAutoApprove('e2e96878-1111-2222-3333-444455556666', true)

  const { ctx, close } = hookCtx(bashPayload)
  const p = permissionRequest(ctx)
  await waitPending(1)
  close()
  assert.deepEqual(await p, {})
})

test('★★ the endpoint accepts `on` only as a boolean', async (t) => {
  await withState(t)
  const call = (body: unknown): Promise<unknown> => {
    const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]) as unknown as IncomingMessage
    Object.assign(req, { headers: { 'content-type': 'application/json' } })
    return sessionAutoApprove({
      req,
      res: {} as ServerResponse,
      url: new URL(`http://agent/sessions/${SESSION}/auto-approve`),
      params: { id: SESSION },
      identity: { login: 'test@example.com', deviceId: '100.0.0.1', via: 'dev' },
    })
  }
  // ⑥ ⚠️⚠️ Silently interpreting strings or numbers does **the opposite of what the user meant**
  for (const bad of [{ on: 'false' }, { on: 'true' }, { on: 1 }, { on: 0 }, {}, { on: null }]) {
    await assert.rejects(() => call(bad), (err: unknown) => err instanceof HttpError && err.status === 400, `accepts ${JSON.stringify(bad)}`)
  }
  // ★ A real toggle goes through and returns the expiry (absolute time)
  const on = (await call({ on: true })) as { ok: boolean; until?: string; saved?: boolean }
  assert.equal(on.ok, true)
  assert.ok(on.until && Number.isFinite(Date.parse(on.until)), `no expiry returned: ${on.until}`)
  assert.equal(on.saved, true)
  // ★ That this endpoint actually changes state (checked on the hook side = confirms the wiring)
  const { ctx } = hookCtx(bashPayload)
  assert.deepEqual(await settled(permissionRequest(ctx)), {
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
  })
  const off = (await call({ on: false })) as { ok: boolean; until?: string }
  assert.equal(off.ok, true)
  assert.equal(off.until, undefined, 'attaches an expiry to off')
  const again = hookCtx(bashPayload)
  const p = permissionRequest(again.ctx)
  await waitPending(1)
  again.close()
  await p

  // ★★ The duration is chosen by **name** (2026-09-24). Absent means 3 hours (old UI); 24h means 24 hours
  const HOUR = 60 * 60 * 1000
  const near = (until: string | undefined, ms: number): boolean =>
    until !== undefined && Math.abs(Date.parse(until) - (Date.now() + ms)) < 60_000
  const three = (await call({ on: true })) as { until?: string }
  assert.ok(near(three.until, 3 * HOUR), `⚠️ not 3 hours although no name was given: ${three.until}`)
  const day = (await call({ on: true, duration: '24h' })) as { until?: string }
  assert.ok(near(day.until, 24 * HOUR), `⚠️ 24h but not 24 hours: ${day.until}`)
  // ⚠️⚠️ Unknown names and raw lengths are 400 (never silently 3 hours = never disagree with what the UI says)
  for (const bad of [{ on: true, duration: '72h' }, { on: true, duration: 86_400_000 }, { on: true, duration: null }]) {
    await assert.rejects(() => call(bad), (err: unknown) => err instanceof HttpError && err.status === 400, `accepts ${JSON.stringify(bad)}`)
  }
  await call({ on: false })
})

test('★★★ no "needs attention" marker remains after an auto-allow', async (t) => {
  await withState(t)
  await setAutoApprove(SESSION, true, Date.now(), '3h', undefined, undefined, undefined, undefined, RUNNING)

  // ⑤ ⚠️⚠️ The "要対応" (needs attention) from `hooks.permission` has only two ways out:
  //    **the latest activity overtakes it**, or **the sweep finds the result**.
  //    This is the shape that stayed **"needs attention" for 21 minutes** on 2026-08-21 (`claude/sessions.ts`).
  //    ⇒ Clear it on the auto-allow path too (it used to be cleared only when `decision === undefined`).
  noteHook({
    event: 'Notification',
    notice: 'permission',
    machine: 'pc-a',
    account: '.claude-r',
    project: 'proj',
    sessionId: SESSION,
    at: new Date().toISOString(),
  })
  assert.ok(hooksFor(SESSION)?.permission, 'precondition: the pending-approval evidence is raised')

  const { ctx } = hookCtx(bashPayload)
  await settled(permissionRequest(ctx))
  assert.equal(hooksFor(SESSION)?.permission, undefined, '⚠️ "needs attention" remains although there is nothing to answer')
})

test('★★★ the list marker is not hidden by `live` (vanishing just because the index is unreadable means it passes but cannot be turned off)', async (t) => {
  await withState(t)
  const now = Date.now()
  await setAutoApprove(SESSION, true, now)
  await setAutoApprove('dead-session', true, now)

  const rows: SessionSummary[] = [
    row({ sessionId: SESSION, live: true }),
    row({ sessionId: 'dead-session', live: false }),
    row({ sessionId: 'other', live: true }),
  ]
  const marked = markAutoApprove(rows, now)
  // ⑦ Check both that the marker is added and that it is not
  assert.ok(marked[0]!.autoApprove, 'no marker (cannot be shown on screen)')
  assert.equal(Date.parse(marked[0]!.autoApprove!.until) > now, true)
  // ⑧ ⚠️⚠️ **Add it even when `live:false`.** Just because `sessions/<pid>.json` is mid-write, corrupt or unreadable due to permissions,
  //    the row becomes `live:false`, but **the allow decision does not look at the index**, so it keeps passing.
  //    ⇒ Hiding it here means "it passes, yet the banner and the off button disappear" (codex high #3)
  assert.ok(
    marked[1]!.autoApprove,
    '⚠️ the marker disappears for a session treated as not alive (it passes but cannot be turned off)',
  )
  assert.equal(marked[2]!.autoApprove, undefined, 'adds a marker to a session that was not turned on')
  // It disappears after the expiry (decided in one place, `autoApproveFor`)
  assert.equal(markAutoApprove(rows, now + 4 * 60 * 60 * 1000)[0]!.autoApprove, undefined)
})

function row(over: Partial<SessionSummary>): SessionSummary {
  return {
    machine: 'pc-a',
    account: '.claude-r',
    sessionId: 'x',
    cwd: '/home/x/proj',
    project: 'proj',
    title: 'proj',
    titleSource: 'fallback',
    status: 'idle',
    live: true,
    lastActivity: '2026-09-07T00:00:00.000Z',
    transcriptBytes: 0,
    ...over,
  }
}

test('★★ SessionEnd (/exit) turns that session\'s auto-approve off; a turn\'s Stop does not (2026-09-26 / user report)', async (t) => {
  await withState(t)
  assert.equal((await setAutoApprove(SESSION, true)).ok, true)
  // ⚠️ A turn ending is not the session ending: auto-approve must survive Stop
  await hook(hookCtx({ hook_event_name: 'Stop', transcript_path: TRANSCRIPT, cwd: '/home/x/proj' }).ctx)
  assert.ok(autoApproveFor(SESSION), '⚠️⚠️ a turn\'s end switched auto-approve off')
  // ★ The session ended ⇒ off (otherwise the phone kept a row for the ended session until expiry)
  await hook(hookCtx({ hook_event_name: 'SessionEnd', transcript_path: TRANSCRIPT, cwd: '/home/x/proj', reason: 'prompt_input_exit' }).ctx)
  assert.equal(autoApproveFor(SESSION), undefined, '⚠️⚠️ auto-approve survived the session\'s end')
})

test('★★ SessionEnd catches an "on" that is still saving (the check is inside the serial chain / codex)', async (t) => {
  await withState(t)
  // ⚠️ Not awaited: the save is in flight when SessionEnd arrives (memory is filled only after the save)
  const on = setAutoApprove(SESSION, true)
  await hook(hookCtx({ hook_event_name: 'SessionEnd', transcript_path: TRANSCRIPT, cwd: '/home/x/proj', reason: 'prompt_input_exit' }).ctx)
  assert.equal((await on).ok, true)
  assert.equal(autoApproveFor(SESSION), undefined, '⚠️⚠️ an "on" that landed during SessionEnd survived the session\'s end')
})

test('★ SessionEnd uses the payload session_id when the transcript path is not under ~/.claude* (as approvals do / codex)', async (t) => {
  await withState(t)
  assert.equal((await setAutoApprove(SESSION, true)).ok, true)
  await hook(hookCtx({ hook_event_name: 'SessionEnd', transcript_path: `/srv/claude-work/projects/-p/${SESSION}.jsonl`, session_id: SESSION, cwd: '/home/x/proj' }).ctx)
  assert.equal(autoApproveFor(SESSION), undefined)
})

test('★ SessionEnd ignores a malformed session_id and leaves other sessions alone', async (t) => {
  await withState(t)
  assert.equal((await setAutoApprove(SESSION, true)).ok, true)
  await hook(hookCtx({ hook_event_name: 'SessionEnd', session_id: '../x', cwd: '/home/x/proj' }).ctx)
  await hook(hookCtx({ hook_event_name: 'SessionEnd', session_id: '00000000-0000-0000-0000-000000000000', cwd: '/home/x/proj' }).ctx)
  assert.ok(autoApproveFor(SESSION))
})

// ── Who did it (2026-09-29) ──────────────────────────────────────────────────
// ★★ Auto-approve was turned on for a session and nobody could tell which of five phones did it.
//   ⇒ Toggles and approval answers name the device in the journal. The lines are captured from the real endpoints
//      (a hand-built string would be a false green / CLAUDE.md §2).

// ⚠️ Two phones, and the whole `by=` field is compared (codex: with one phone, hard-coding the actor passed;
//   "contains the prefix" also let a login ride along). The login of each identity carries an email-like marker
//   that must never reach the journal.
const PHONE_A: Identity = { login: 'a@example.com', deviceId: '5mrRnXP20fRrDRbpzeVE2O21n1M9yPCbc24GQvl-rNQ', via: 'device' }
const PHONE_B: Identity = { login: 'b@example.com', deviceId: 'H_XhoF0KyujPPS75JRJsc4HWCq06u88Y6S3sVvs1b-Y', via: 'device' }

function bodyCtx(url: string, params: Record<string, string>, body: unknown, identity: Identity): Ctx {
  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]) as unknown as IncomingMessage
  Object.assign(req, { headers: { 'content-type': 'application/json' } })
  return { req, res: {} as ServerResponse, url: new URL(url), params, identity }
}

/** Journal lines (log and warn) written while `run` runs */
async function logsOf(t: { after: (fn: () => void) => void }, run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = []
  const orig = { log: console.log, warn: console.warn }
  const grab = (...a: unknown[]) => void lines.push(a.map(String).join(' '))
  console.log = grab
  console.warn = grab
  t.after(() => void Object.assign(console, orig))
  try {
    await run()
  } finally {
    Object.assign(console, orig)
  }
  return lines
}

/** The `by=` field of the lines that start with `prefix` (the whole value, up to the next space) */
//   ⚠️ Only the action lines (`session=` / `key=`): the generic "save failed" line names a file, not an action
const actors = (lines: string[], prefix: string): string[] =>
  lines.filter((l) => l.startsWith(prefix) && / (session|key)=/.test(l)).map((l) => /(?:^| )by=(\S+)/.exec(l)?.[1] ?? '(none)')

const noLogin = (lines: string[]) => assert.ok(!lines.some((l) => l.includes('@example.com')), `⚠️ a login went into the journal: ${lines.join(' / ')}`)

const toggle = (who: Identity, on: boolean) =>
  sessionAutoApprove(bodyCtx(`http://agent/sessions/${SESSION}/auto-approve`, { id: SESSION }, { on, duration: '24h' }, who))

test('★★ turning auto-approve on and off names exactly the device that asked', async (t) => {
  await withState(t)
  const on = await logsOf(t, () => toggle(PHONE_A, true))
  assert.deepEqual(actors(on, '[auto]'), ['device:5mrRnXP2'])
  const off = await logsOf(t, () => toggle(PHONE_B, false))
  assert.deepEqual(actors(off, '[auto]'), ['device:H_XhoF0K'])
  noLogin([...on, ...off])
})

test('★★ a toggle whose save fails still names the device (off: memory already dropped it)', async (t) => {
  // ⚠️ root ignores the permission bits, so the save would not fail and the failure branch would go untested (codex)
  if (process.getuid?.() === 0) return t.skip('running as root: chmod cannot make the save fail')
  const dir = await withState(t)
  assert.equal((await toggle(PHONE_A, true)).ok, true)
  // ⚠️ Read-only state dir. Restored before cleanup (`t.after` would run it after `rm`)
  await chmod(dir, 0o500)
  try {
    let offRes: unknown
    const off = await logsOf(t, async () => void (offRes = await toggle(PHONE_B, false)))
    // ★ The save really failed (otherwise the failure branch was not exercised)
    assert.deepEqual(offRes, { ok: false, reason: (offRes as { reason?: string }).reason, saved: false })
    assert.deepEqual(actors(off, '[auto]'), ['device:H_XhoF0K'], `the failed "off" does not name the phone: ${off.join(' / ')}`)
    let onRes: unknown
    const on = await logsOf(t, async () => void (onRes = await toggle(PHONE_A, true)))
    assert.deepEqual(onRes, { ok: false, reason: (onRes as { reason?: string }).reason, saved: false })
    assert.deepEqual(actors(on, '[auto]'), ['device:5mrRnXP2'], `the refused "on" does not name the phone: ${on.join(' / ')}`)
    noLogin([...on, ...off])
  } finally {
    await chmod(dir, 0o700)
  }
})

test('★★ answering an approval names exactly the device that answered', async (t) => {
  await withState(t)
  const answerAs = async (who: Identity): Promise<string[]> => {
    const { ctx, close } = hookCtx(bashPayload)
    t.after(close)
    const waiting = permissionRequest(ctx)
    await waitPending(1)
    const key = listPending()[0]!.key
    const lines = await logsOf(t, () => permissionAnswer(bodyCtx('http://agent/permission/answer', {}, { key, behavior: 'allow' }, who)))
    await settled(waiting)
    return lines
  }
  const a = await answerAs(PHONE_A)
  assert.deepEqual(actors(a, '[perm] allow'), ['device:5mrRnXP2'])
  const b = await answerAs(PHONE_B)
  assert.deepEqual(actors(b, '[perm] allow'), ['device:H_XhoF0K'])
  noLogin([...a, ...b])
})

test('a Codex card refuses a denial that carries a reason (it has nowhere to go), and still takes a plain one', async (t) => {
  await withState(t)
  const waiting = waitForDecision(
    { key: 'codex:abc#1', machine: 'pc-a', account: '.codex', project: 'proj', sessionId: 'thread-1', toolName: 'Bash', tool: 'codex', summary: 'touch x', at: '2026-11-14T12:00:00.000Z' },
    () => undefined,
  )
  const refused = await permissionAnswer(
    bodyCtx('http://agent/permission/answer', {}, { key: 'codex:abc#1', behavior: 'deny', feedback: 'do it differently' }, PHONE_A),
  )
  assert.equal(refused.ok, false)
  assert.match(refused.reason ?? '', /Codex/)
  assert.equal(listPending().length, 1, 'the card is still there')
  const plain = await permissionAnswer(bodyCtx('http://agent/permission/answer', {}, { key: 'codex:abc#1', behavior: 'deny' }, PHONE_A))
  assert.equal(plain.ok, true)
  assert.deepEqual(await waiting, { behavior: 'deny', fromPhone: true })
})

test('★ the list marks Codex rows too (a Codex approval passes while the entry is on, so the row must show it)', async () => {
  const src = await readFile(fileURLToPath(new URL('./sessions.ts', import.meta.url)), 'utf8')
  // ⚠️ Executed lines only (the comments around it say the same words)
  const code = src
    .split('\n')
    .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
    .join('\n')
  assert.match(code, /markAutoApprove\(\[[^\]]*\.\.\.\(await codexRows\(\)\)[^\]]*\], now\)/)
})

test('★ /permissions marks a Codex row\'s auto-approve entry as Codex, and only that one (codex review, medium #7)', async (t) => {
  await withState(t)
  const codexId = 'codex-0123abcd0123abcd-01a1d8d9-66fc-7823-968f-c97d7234176e'
  assert.equal((await setAutoApprove(SESSION, true, Date.now())).ok, true)
  assert.equal((await setAutoApprove(codexId, true, Date.now())).ok, true)
  const marks = (await permissions()).autoApprove
  assert.deepEqual(
    marks.map((m) => [m.id, 'tool' in m ? m.tool : undefined]).sort(),
    [[SESSION, undefined], [codexId, 'codex']].sort(),
  )
})

// --- Codex questions (2026-11-16): the phone sends labels and notes, the agent builds the answer ---

const CODEX_ROW = { machine: 'pc-a', account: '.codex', project: 'proj', sessionId: 'thread-q', tool: 'codex' } as SessionSummary
const CODEX_Q: CodexQuestion = {
  requestId: 7,
  threadId: 'thread-q',
  turnId: 'turn-q',
  itemId: 'call-q',
  questions: [
    { id: 'purpose', question: '目的は？', header: '目的', options: [{ label: '学習' }, { label: '発信' }], other: true },
    { id: 'editing', question: '書き方は？', options: [{ label: 'ブラウザ' }, { label: 'Git' }], other: false },
  ],
}

function asking(t: { after: (fn: () => void) => void }) {
  const ask = askCodexQuestion({ generation: () => 1, changed: () => undefined, now: () => new Date() })
  let withdraw: () => void = () => undefined
  const reply = ask(CODEX_Q, CODEX_ROW, (w) => (withdraw = w))
  t.after(() => withdraw())
  return reply
}

const answerCodex = (body: Record<string, unknown>) =>
  permissionAnswer(bodyCtx('http://agent/permission/answer', {}, { key: listPending()[0]!.key, ...body }, PHONE_A))

test('★★ a Codex question: labels and notes from the phone become the answer the agent builds (ids never sent)', async (t) => {
  await withState(t)
  const reply = asking(t)
  const card = listPending()[0]!
  assert.equal(card.tool, 'codex')
  assert.equal(card.interaction?.kind, 'question')
  assert.ok(!JSON.stringify(card).includes('purpose'), 'the question ids stay on the agent')
  const res = await answerCodex({ behavior: 'allow', answers: { '書き方は？': ['Git'] }, notes: { '目的は？': '仕事で使う', '書き方は？': '画像も' } })
  assert.deepEqual(res, { ok: true })
  assert.deepEqual(await reply, {
    type: 'answers',
    result: {
      answers: {
        purpose: { answers: ['None of the above', 'user_note: 仕事で使う'] },
        editing: { answers: ['Git', 'user_note: 画像も'] },
      },
    },
  })
})

test('★★ a Codex question: an answer that does not fit is refused and the card stays', async (t) => {
  await withState(t)
  void asking(t)
  const bad = await answerCodex({ behavior: 'allow', answers: { '目的は？': ['学習'] }, notes: { '書き方は？': 'なんでも' } })
  assert.equal(bad.ok, false, 'a note alone where only an option may answer')
  const shown = await answerCodex({ behavior: 'allow', answers: { '目的は？': ['学習'], '書き方は？': ['FTP'] } })
  assert.equal(shown.ok, false, 'a label that was not shown')
  assert.equal(listPending().length, 1)
})

test('★★ a Codex question: deny from the phone is "stop the turn", not an answer', async (t) => {
  await withState(t)
  const reply = asking(t)
  assert.deepEqual(await answerCodex({ behavior: 'deny' }), { ok: true })
  assert.deepEqual(await reply, { type: 'stop' })
})

test('★★★ auto-approve never answers a Codex question (the card is raised)', async (t) => {
  await withState(t)
  assert.equal((await setAutoApprove('thread-q', true, Date.now())).ok, true)
  const reply = asking(t)
  assert.equal(listPending().length, 1, 'a card, not an answer')
  const out = await Promise.race([reply, new Promise((r) => setTimeout(() => r('pending'), 50))])
  assert.equal(out, 'pending', 'nothing answered it')
})

test('★ notes are refused on a card that does not take them (a Codex command card here)', async (t) => {
  await withState(t)
  const waiting = waitForDecision(
    { key: 'codex:abc#1', machine: 'pc-a', account: '.codex', project: 'proj', sessionId: 'thread-1', toolName: 'Bash', tool: 'codex', summary: 'touch x', at: '2026-11-14T12:00:00.000Z' },
    () => undefined,
  )
  const res = await permissionAnswer(bodyCtx('http://agent/permission/answer', {}, { key: 'codex:abc#1', behavior: 'allow', notes: { x: 'y' } }, PHONE_A))
  assert.equal(res.ok, false)
  assert.equal(listPending().length, 1)
  void waiting
})

test('★★ agy (2026-11-20): "on" only for a conversation its agy could be answered in; "off" always; the marks say agy', async (t) => {
  const dir = await withState(t)
  const AGY = 'agy-062a8f25-9451-42f3-ae93-34a208e99365'
  const ctx = (on: boolean) => bodyCtx(`http://agent/sessions/${AGY}/auto-approve`, { id: AGY }, on ? { on, agy: true } : { on }, PHONE_A)
  // ⚠️ an older PWA (no `agy: true`) is refused before anything is looked up
  await assert.rejects(
    sessionAutoApprove(bodyCtx(`http://agent/sessions/${AGY}/auto-approve`, { id: AGY }, { on: true }, PHONE_A), (() => assert.fail('looked up')) as never),
    (e: unknown) => e instanceof HttpError && e.status === 409 && /更新|Update/.test(e.message),
  )
  // no agy shows it (an empty status directory) ⇒ refused, nothing turned on
  const none = () => ({ dir: join(dir, 'agy'), home: join(dir, 'home'), isAgy: () => false, now: Date.now(), aliveProcStart: () => null, locksOf: () => [] })
  await assert.rejects(sessionAutoApprove(ctx(true), none as never), (e: unknown) => e instanceof HttpError && e.status === 409)
  assert.equal(autoApproveFor(AGY), undefined)
  // a malformed agy id ⇒ refused the same way (never handed on as a Claude id)
  await assert.rejects(
    sessionAutoApprove(bodyCtx('http://agent/sessions/agy-nope/auto-approve', { id: 'agy-nope' }, { on: true, agy: true }, PHONE_A), none as never),
    (e: unknown) => e instanceof HttpError && e.status === 409,
  )
  // "off" is never refused (whatever the agy)
  await setAutoApprove(AGY, true)
  const off = await sessionAutoApprove(ctx(false), none as never)
  assert.equal(off.ok, true)
  assert.equal(autoApproveFor(AGY), undefined)
  // the list's mark names the tool (a row built from it must not pass for Claude)
  await setAutoApprove(AGY, true)
  const page = await permissions()
  assert.deepEqual(page.autoApprove.find((m) => m.id === AGY)?.tool, 'agy')
})

test('★★ agy "on": bound to the agy process when it takes effect; an older "on" whose lookup outlived another toggle is refused', async (t) => {
  const dir = await withState(t)
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const { agyGrantOwner, resetAgyGrantOwners } = await import('../agy/grants.ts')
  resetAgyGrantOwners()
  t.after(() => resetAgyGrantOwners())
  const CONV = '062a8f25-9451-42f3-ae93-34a208e99365'
  const AGY = `agy-${CONV}`
  mkdirSync(join(dir, 'agy'), { recursive: true })
  mkdirSync(join(dir, 'panes'), { recursive: true })
  writeFileSync(join(dir, 'agy', 'pid-100.json'), JSON.stringify({ nyanPid: 100, nyanBusyAt: 1, input: { conversation_id: CONV, cwd: '/home/user/p', agent_state: 'idle' } }))
  writeFileSync(join(dir, 'panes', '100.json'), JSON.stringify({ pid: 100, procStart: '1', socket: join(dir, 's'), startedAt: 5000, paste: true }))
  let during: (() => void) | undefined
  const deps = () => ({
    dir: join(dir, 'agy'),
    home: join(dir, 'home'),
    isAgy: (p: number) => p === 100,
    now: Date.now(),
    aliveProcStart: () => '1',
    locksOf: () => {
      during?.()
      during = undefined
      return [CONV]
    },
  })
  const ctx = (on: boolean) => bodyCtx(`http://agent/sessions/${AGY}/auto-approve`, { id: AGY }, on ? { on, agy: true } : { on }, PHONE_A)
  const ok = await sessionAutoApprove(ctx(true), deps as never)
  assert.equal(ok.ok, true)
  assert.deepEqual(agyGrantOwner(CONV), { pid: 100, startedAt: 5000 })
  // ⚠️ another phone turns it off while this "on" is looking the agy up
  await sessionAutoApprove(ctx(false), deps as never)
  during = () => void setAutoApprove(AGY, false)
  await assert.rejects(sessionAutoApprove(ctx(true), deps as never), (e: unknown) => e instanceof HttpError && e.status === 409)
  assert.equal(autoApproveFor(AGY), undefined, 'the newer "off" stands')
})

test('★★ "on" for a Claude session binds the grant to the running process the route found (2026-12-08 security review)', async (t) => {
  await withState(t)
  const asked: string[] = []
  setClaudeProcLookupForTest(async (id) => (asked.push(id), { pid: 4242, procStart: 'start-1' }))
  assert.equal((await toggle(PHONE_A, true)).ok, true)
  assert.deepEqual(asked, [SESSION])
  assert.deepEqual(autoApproveFor(SESSION)?.proc, { pid: 4242, procStart: 'start-1' })
  // ⚠️ Off never looks the process up (it is never refused)
  assert.equal((await toggle(PHONE_A, false)).ok, true)
  assert.deepEqual(asked, [SESSION])
})

test('★★ "on" for a Claude session whose process cannot be found is refused (round 2: an unbound grant would pass a resume)', async (t) => {
  await withState(t)
  setClaudeProcLookupForTest(async () => undefined)
  await assert.rejects(toggle(PHONE_A, true), (e: unknown) => e instanceof HttpError && e.status === 409)
  assert.equal(autoApproveFor(SESSION), undefined)
})

// ── ★★ Approvals the CLI wants a person at the PC for (2026-12-27 / `needsPcOf`)

const mcpPayload = (tool: string, suggestions?: unknown) => ({
  ...bashPayload,
  tool_name: tool,
  tool_input: { a: '1' },
  ...(suggestions === undefined ? {} : { permission_suggestions: suggestions }),
})
const answerWith = (body: Record<string, unknown>) =>
  permissionAnswer(bodyCtx('http://agent/permission/answer', {}, { key: listPending()[0]!.key, ...body }, PHONE_A))

test('★★★ an MCP sign-in: allow is refused with where to answer, the card stays, deny goes through', async (t) => {
  await withState(t)
  const wait = permissionRequest(hookCtx(mcpPayload('mcp__rig__complete_authentication', [])).ctx)
  await waitPending(1)
  assert.equal(listPending()[0]!.needsPc, 'always')
  const r = await answerWith({ behavior: 'allow' })
  assert.equal(r.ok, false)
  assert.match(r.reason ?? '', /PC/)
  assert.equal(listPending().length, 1, 'the card must stay: the PC is still waiting')
  assert.equal((await answerWith({ behavior: 'deny' })).ok, true)
  assert.equal(((await settled(wait)) as { hookSpecificOutput: { decision: { behavior: string } } }).hookSpecificOutput.decision.behavior, 'deny')
})

test('★★ a tool that only looks like it keeps its allow; an ordinary MCP tool has no mark', async (t) => {
  await withState(t)
  const wait = permissionRequest(hookCtx(mcpPayload('mcp__rig__needsui', [])).ctx)
  await waitPending(1)
  assert.equal(listPending()[0]!.needsPc, 'likely')
  assert.equal((await answerWith({ behavior: 'allow' })).ok, true)
  await settled(wait)
  const plain = permissionRequest(hookCtx(mcpPayload('mcp__rig__ping')).ctx)
  await waitPending(1)
  assert.equal(listPending()[0]!.needsPc, undefined)
  assert.equal((await answerWith({ behavior: 'allow' })).ok, true)
  await settled(plain)
})

test('★★★ auto-approve raises the card for them instead of a silent stop', async (t) => {
  await withState(t)
  await setAutoApprove(SESSION, true, Date.now(), '3h', undefined, undefined, undefined, undefined, RUNNING)
  const wait = permissionRequest(hookCtx(mcpPayload('mcp__rig__complete_authentication', [])).ctx)
  await waitPending(1)
  await answerWith({ behavior: 'deny' })
  await settled(wait)
  // ★ Control: an ordinary MCP tool still passes by itself
  await settled(permissionRequest(hookCtx(mcpPayload('mcp__rig__ping')).ctx))
})

test('★★ a background agent\'s sign-in: the refusal does not promise a prompt on the PC', async (t) => {
  await withState(t)
  const payload = { ...mcpPayload('mcp__rig__complete_authentication', []), agent_id: 'a1', agent_type: 'general-purpose' }
  const wait = permissionRequest(hookCtx(payload).ctx)
  // ★ Its card is quiet for the first seconds (`QUIET_MS`), so it is not in `listPending` yet
  for (let i = 0; i < 400 && pendingWithMeta().length === 0; i++) await new Promise((r) => setTimeout(r, 5))
  const key = pendingWithMeta()[0]!.info.key
  const send = (behavior: string) => permissionAnswer(bodyCtx('http://agent/permission/answer', {}, { key, behavior }, PHONE_A))
  const r = await send('allow')
  assert.equal(r.ok, false)
  assert.match(r.reason ?? '', /拒否すると|deny it/)
  assert.equal((await send('deny')).ok, true)
  await settled(wait)
})

/** A sign-in card with a real address in it */
async function signInCard(): Promise<{ wait: Promise<unknown>; key: string }> {
  const payload = { ...mcpPayload('mcp__rig__complete_authentication', []), tool_input: { callback_url: 'http://localhost:5123/callback?code=c0de&state=s' } }
  const wait = permissionRequest(hookCtx(payload).ctx)
  await waitPending(1)
  return { wait, key: listPending()[0]!.key }
}
const claude = (status: number | undefined, opened: string[] = []) => ({
  proc: async () => ({ pid: 1 }),
  connect: async () => ({ destroy: () => undefined }) as unknown as Socket,
  listens: async () => true,
  open: async (_: Socket, cb: { path: string }) => {
    opened.push(cb.path)
    return status
  },
})

test('★★ signInHere: only a certain sign-in with the right kind of address', () => {
  const build = (suggestions: unknown, callback_url: string) =>
    buildPermissionInfo({ ...mcpPayload('mcp__rig__complete_authentication', []), permission_suggestions: suggestions, tool_input: { callback_url } } as never)
  const good = 'http://localhost:5123/callback?code=c&state=s'
  assert.equal(build([], good).signInHere, true)
  // ⚠️ Another address: the card must keep saying "on the PC", not offer a button that cannot work
  assert.equal(build([], 'http://localhost:5123/admin?code=c&state=s').signInHere, undefined)
  // ⚠️ Not certain (`likely`: may be a server's own tool of that name): its plain "Allow" stays the only one
  const likely = build(undefined, good)
  assert.equal(likely.needsPc, 'likely')
  assert.equal(likely.signInHere, undefined)
})

test('★★★ "finish signing in": handed over once, then the waiting call is closed with a note', async (t) => {
  await withState(t)
  const { wait, key } = await signInCard()
  assert.equal(listPending()[0]!.signInHere, true)
  // ⚠️ A bare allow (an older PWA: it never showed the warning) is still refused
  assert.equal((await answerWith({ behavior: 'allow' })).ok, false)
  const opened: string[] = []
  const press = () => finishSignIn({ key, behavior: 'allow', signIn: true }, 'device:x', claude(200, opened))
  const [a, b] = await Promise.all([press(), press()])
  assert.deepEqual([a.ok, b.ok], [true, false], 'a second press does not open it again')
  assert.deepEqual(opened, ['/callback?code=c0de&state=s'])
  const d = ((await settled(wait)) as { hookSpecificOutput: { decision: { behavior: string; message?: string } } }).hookSpecificOutput.decision
  assert.equal(d.behavior, 'deny')
  assert.match(d.message ?? '', /Not a refusal/)
  assert.doesNotMatch(d.message ?? '', /c0de/)
  assert.equal((await press()).ok, false, 'gone')
  assert.equal(opened.length, 1)
})

test('★★ "finish signing in" that does not go through keeps the card, and can be pressed again', async (t) => {
  await withState(t)
  const { wait, key } = await signInCard()
  const body = { key, behavior: 'allow', signIn: true }
  for (const deps of [claude(400), claude(undefined), { ...claude(200), proc: async () => undefined }]) {
    const r = await finishSignIn(body, 'device:x', deps)
    assert.equal(r.ok, false)
    assert.ok(r.reason)
    assert.equal(r.unsure, deps.open && (await deps.open({} as Socket, { path: '' })) === undefined ? true : undefined)
    assert.equal(listPending().length, 1)
  }
  assert.equal((await finishSignIn(body, 'device:x', claude(200))).ok, true)
  await settled(wait)
})

test('★★★ a deny while the sign-in is on its way is not "ok"; a deny never starts one', async (t) => {
  await withState(t)
  const { wait, key } = await signInCard()
  const opened: string[] = []
  await assert.rejects(finishSignIn({ key, behavior: 'deny', signIn: true }, 'device:x', claude(200, opened)))
  assert.deepEqual(opened, [])
  assert.equal(listPending().length, 1)
  let denied: { ok: boolean } | undefined
  const deps = { ...claude(200), open: async () => ((denied = await answerWith({ behavior: 'deny' })), 200) }
  assert.equal((await finishSignIn({ key, behavior: 'allow', signIn: true }, 'device:x', deps)).ok, true)
  assert.equal(denied?.ok, false, 'the second phone must not read "denied"')
  const d = ((await settled(wait)) as { hookSpecificOutput: { decision: { message?: string } } }).hookSpecificOutput.decision
  assert.match(d.message ?? '', /Not a refusal/)
})

/** A sign-in card with its transcript. `answered` writes what the PC's answer leaves there (⚠️ the hook stays open) */
async function signInOnDisk(dir: string): Promise<{ wait: Promise<unknown>; key: string; answered: () => Promise<void> }> {
  const folder = join(dir, '.claude-r', 'projects', '-x')
  await mkdir(folder, { recursive: true })
  const file = join(folder, `${SESSION}.jsonl`)
  const tool_input = { callback_url: 'http://localhost:5123/callback?code=c0de&state=s' }
  const name = 'mcp__rig__complete_authentication'
  const line = (type: string, block: unknown) =>
    JSON.stringify({ type, timestamp: new Date(Date.now() + 1000).toISOString(), message: { content: [block] } }) + '\n'
  const use = line('assistant', { type: 'tool_use', id: 'c1', name, input: tool_input })
  await writeFile(file, use)
  const wait = permissionRequest(hookCtx({ ...mcpPayload(name, []), tool_input, transcript_path: file }).ctx)
  await waitPending(1)
  return {
    wait,
    key: listPending()[0]!.key,
    answered: () => writeFile(file, use + line('user', { type: 'tool_result', tool_use_id: 'c1', content: 'no', is_error: true })),
  }
}

test('★★★ answered on the PC while we look (the hook still open): nothing is sent', async (t) => {
  const c = await signInOnDisk(await withState(t))
  const opened: string[] = []
  const deps = { ...claude(200, opened), listens: async () => (await c.answered(), true) }
  const r = await finishSignIn({ key: c.key, behavior: 'allow', signIn: true }, 'device:x', deps)
  assert.equal(r.ok, false)
  assert.deepEqual(opened, [])
  assert.deepEqual(await settled(c.wait), {})
})

test('★★ answered on the PC before the press: told so at once', async (t) => {
  const c = await signInOnDisk(await withState(t))
  await c.answered()
  // ⚠️ No config is loaded here: reaching the look-up of the process would throw
  const r = await answerWith({ behavior: 'allow', signIn: true })
  assert.equal(r.ok, false)
  assert.match(r.reason ?? '', /対応済み|already handled/)
  assert.deepEqual(await settled(c.wait), {})
})

test('★★★ signIn on any other card is refused, never an allow', async (t) => {
  await withState(t)
  const wait = permissionRequest(hookCtx(mcpPayload('mcp__rig__ping')).ctx)
  await waitPending(1)
  assert.equal(listPending()[0]!.signInHere, undefined)
  await assert.rejects(answerWith({ behavior: 'allow', signIn: true }))
  assert.equal(listPending().length, 1)
  assert.equal((await answerWith({ behavior: 'deny' })).ok, true)
  await settled(wait)
  // ⚠️ With a real address too: an ordinary tool, and one that is only likely a sign-in
  const tool_input = { callback_url: 'http://localhost:5123/callback?code=c&state=s' }
  for (const p of [
    { ...mcpPayload('mcp__rig__ping'), tool_input },
    { ...mcpPayload('mcp__rig__complete_authentication', []), permission_suggestions: undefined, tool_input },
  ]) {
    const w = permissionRequest(hookCtx(p).ctx)
    await waitPending(1)
    const opened: string[] = []
    await assert.rejects(finishSignIn({ key: listPending()[0]!.key, behavior: 'allow', signIn: true }, 'device:x', claude(200, opened)))
    assert.deepEqual(opened, [])
    assert.equal((await answerWith({ behavior: 'deny' })).ok, true)
    await settled(w)
  }
})

test('★★ the phone\'s press reaches finishSignIn (nobody listens there in a test: refused, the card stays)', async (t) => {
  await withState(t)
  await loadConfig() // (the real lookup of the session's process; the state directory is the test's own)
  const { wait } = await signInCard()
  const r = await answerWith({ behavior: 'allow', signIn: true })
  assert.equal(r.ok, false)
  assert.match(r.reason ?? '', /確認できません|Could not see/)
  assert.equal((await answerWith({ behavior: 'deny' })).ok, true)
  await settled(wait)
})

/** A transcript with one MCP call waiting, and the sign-in question the CLI asks about it */
async function signInCase(dir: string): Promise<{ payload: Record<string, unknown>; question: string; finish: () => Promise<void> }> {
  const folder = join(dir, '.claude-r', 'projects', '-x')
  const file = join(folder, `${SESSION}.jsonl`)
  await mkdir(folder, { recursive: true })
  const line = (type: string, ms: number, block: unknown) =>
    JSON.stringify({ type, timestamp: new Date(Date.now() + ms).toISOString(), message: { content: [block] } }) + '\n'
  const use = line('assistant', -1000, { type: 'tool_use', id: 'm1', name: 'mcp__rig__x', input: {} })
  await writeFile(file, use)
  const question = 'MCP server "rig" needs you to sign in to use this tool. Sign in now?'
  return {
    question,
    payload: {
      ...bashPayload,
      transcript_path: file,
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question, multiSelect: false, options: [{ label: 'Not now' }, { label: 'Sign in with browser' }] }], metadata: { source: 'mcp_step_up_reauth' } },
    },
    finish: () => writeFile(file, use + line('user', 1000, { type: 'tool_result', tool_use_id: 'm1', content: 'ok' })),
  }
}

test('★★★ a sign-in question already settled on the PC: a late press is told so, not "ok"', async (t) => {
  const c = await signInCase(await withState(t))
  const wait = permissionRequest(hookCtx(c.payload).ctx)
  await waitPending(1)
  assert.equal(listPending()[0]!.signInOnPc, true)
  await c.finish()
  const r = await answerWith({ behavior: 'allow', answers: { [c.question]: ['Sign in with browser'] } })
  assert.equal(r.ok, false, 'pressed after it was over: must not read as answered')
  assert.deepEqual(await settled(wait), {})
})

test('★★★ a sign-in question settled on the PC goes by itself (nobody asks for the list)', async (t) => {
  const c = await signInCase(await withState(t))
  const wait = permissionRequest(hookCtx(c.payload).ctx)
  await waitPending(1)
  await c.finish()
  assert.deepEqual(await settled(wait, 8000), {}) // one round of `SIGN_IN_WATCH_MS`
})

test('★★★ the link is looked for only after "Sign in with browser" was chosen on the phone, in the CLI\'s own question', async (t) => {
  await withState(t)
  await loadConfig()
  const question = 'MCP server "rig" needs you to sign in to use this tool. Sign in now?'
  const ask = (metadata: unknown) => ({
    ...mcpPayload('AskUserQuestion'),
    tool_input: { questions: [{ question, header: 'MCP', multiSelect: false, options: [{ label: 'Not now', description: '' }, { label: 'Sign in with browser', description: '' }] }], metadata },
  })
  const cli = { source: 'mcp_step_up_reauth' }
  const seen = { pane: { pid: 7, procStart: 'S', socketPath: '/s' }, old: 'https://earlier.example/' }
  const allow = (label: string) => ({ behavior: 'allow', answers: { [question]: [label] } })
  for (const [name, metadata, readable, reply, want] of [
    ['chosen', cli, true, allow('Sign in with browser'), true],
    ["chosen by a team's leader", cli, true, allow('Sign in with browser'), false],
    ['not now', cli, true, allow('Not now'), false],
    ['denied', cli, true, { behavior: 'deny' }, false],
    ['the screen cannot be read', cli, false, allow('Sign in with browser'), false],
    ['a question of the model with the same words', { source: 'x' }, true, allow('Sign in with browser'), false],
  ] as const) {
    const watched: unknown[] = []
    const wait = permissionRequest(hookCtx(ask(metadata)).ctx, {
      look: async () => (readable ? seen : undefined),
      watch: async (...a: unknown[]) => void watched.push(a),
    })
    await waitPending(1)
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(listPending()[0]!.signInLink, metadata === cli && readable ? true : undefined, name)
    const r = name.includes('leader') ? answerPermission({ key: listPending()[0]!.key, ...reply }, 'team:x') : await answerWith(reply)
    assert.equal(r.ok, true, name)
    await settled(wait)
    await new Promise((r) => setTimeout(r, 5))
    // ★ with what was seen when the question came (whose it is, and the earlier link)
    assert.deepEqual(watched, want ? [[SESSION, 'rig', seen]] : [], name)
  }
})
