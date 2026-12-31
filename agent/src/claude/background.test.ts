// A background session's hidden terminal (`background.ts` / `scripts/bg_view.py`) with a stand-in for `claude`:
// the real relay and the real view, and a program that says what was typed into it.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { ConfigDir } from './configDirs.ts'
import { attachCommand, hasOwnScope, outlivesUs } from './background.ts'
import { dismissDialog, findPane, scanPanes, sendKeysToSession } from './keys.ts'
import { aliveProcStartFreshSync } from './sessionIndex.ts'

const skip = spawnSync('python3', ['--version']).status !== 0

async function world(t: TestContext, status = 'idle'): Promise<{ base: string; dir: ConfigDir; pid: number; sid: string; typed: () => string; index: (status: string) => Promise<void> }> {
  const base = await mkdtemp(join(tmpdir(), 'nyan-bg-'))
  const keep = ['NYAN_REMOTE_STATE_DIR', 'NYAN_REMOTE_CLAUDE_BIN', 'XDG_RUNTIME_DIR', 'PATH'].map((k) => [k, process.env[k]] as const)
  process.env.NYAN_REMOTE_STATE_DIR = join(base, 'state')
  process.env.NYAN_REMOTE_CLAUDE_BIN = join(base, 'claude')
  // ⚠️ No user systemd here (it would need the real runtime directory): the view starts plainly
  process.env.XDG_RUNTIME_DIR = base
  await mkdir(join(base, 'state', 'panes'), { recursive: true })
  await writeFile(
    join(base, 'claude'),
    `#!/usr/bin/env python3
import os,sys,tty
open(${JSON.stringify(join(base, 'args'))},'a').write(' '.join(sys.argv[1:])+'\\n')
tty.setraw(0); os.write(1,b'\\x1b[?2004h')
while True:
    d=os.read(0,4096)
    if not d: break
    open(${JSON.stringify(join(base, 'typed'))},'ab').write(d)
`,
    { mode: 0o755 },
  )
  // The session itself: a process that only lives
  const session = spawn('sleep', ['60'], { stdio: 'ignore' })
  const pid = session.pid!
  // ★ One per test: the "not twice in a row" memory is per session
  const sid = `S-${pid}`
  const dir: ConfigDir = { account: '.claude', dir: join(base, 'cfg'), projectsDir: join(base, 'cfg', 'projects') }
  await mkdir(join(dir.dir, 'sessions'), { recursive: true })
  const index = (st: string): Promise<void> =>
    writeFile(join(dir.dir, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: sid, kind: 'bg', jobId: '1a2b3c4d', status: st, procStart: aliveProcStartFreshSync(pid) }))
  await index(status)
  t.after(async () => {
    session.kill()
    // ends the view (its `claude attach` goes with it)
    const v = spawnSync('pgrep', ['-f', `bg_view.py --pid ${pid} `], { encoding: 'utf8' }).stdout.trim()
    for (const p of v.split('\n').filter(Boolean)) process.kill(Number(p))
    for (const [k, val] of keep) {
      if (val === undefined) delete process.env[k]
      else process.env[k] = val
    }
    await rm(base, { recursive: true, force: true })
  })
  return { base, dir, pid, sid, index, typed: () => (existsSync(join(base, 'typed')) ? readFileSync(join(base, 'typed'), 'latin1') : '') }
}
const settle = (ms = 300): Promise<void> => new Promise((r) => setTimeout(r, ms))
const free = { hasPendingApproval: () => false }

test('★★★ text reaches a background session as keystrokes, through one shared view', { skip }, async (t) => {
  const w = await world(t)
  assert.deepEqual((await scanPanes([w.dir])).bySession.get(w.sid), { reason: 'no-relay', bg: { jobId: '1a2b3c4d', pid: w.pid, procStart: aliveProcStartFreshSync(w.pid), configDir: w.dir.dir } })
  assert.equal((await sendKeysToSession([w.dir], w.sid, 'hello', free)).ok, true)
  assert.equal((await sendKeysToSession([w.dir], w.sid, 'again', free)).ok, true)
  await settle()
  assert.equal(w.typed(), 'hello\ragain\r')
  assert.equal(readFileSync(join(w.base, 'args'), 'utf8'), 'attach 1a2b3c4d\n')
  // ★ Its end takes back the announcement (the terminal is gone by then: `termios.error` in relay.py)
  const view = spawnSync('pgrep', ['-f', `bg_view.py --pid ${w.pid} `], { encoding: 'utf8' }).stdout.trim()
  process.kill(Number(view))
  await settle(1500)
  assert.equal(existsSync(join(w.base, 'state', 'panes', `${w.pid}.json`)), false)
})

test('★★★ the start time is compared as elsewhere: a Mac writes "Jan  1" and the relay "Jan 1" (2026-12-31)', { skip }, async (t) => {
  const w = await world(t)
  const file = join(w.dir.dir, 'sessions', `${w.pid}.json`)
  const entry = JSON.parse(readFileSync(file, 'utf8'))
  await writeFile(file, JSON.stringify({ ...entry, procStart: ` ${entry.procStart.replace(/ /g, '  ')} ` }))
  assert.equal((await sendKeysToSession([w.dir], w.sid, 'hello', free)).ok, true)
  await settle()
  assert.equal(w.typed(), 'hello\r')
})

test('★ where a session outlives nyan-team: a Mac as it is; elsewhere only with a scope of its own', () => {
  assert.equal(outlivesUs('darwin'), true)
  assert.equal(outlivesUs('linux'), hasOwnScope())
})

test('★★ no view can be opened: no-relay (the caller goes to the inbox), never a throw', { skip }, async (t) => {
  const w = await world(t)
  process.env.NYAN_REMOTE_CLAUDE_BIN = join(w.base, 'missing')
  assert.deepEqual(await findPane([w.dir], w.sid), { reason: 'no-relay' })
})

test('★★ an announcement left by a view that was killed is not typed into: a new one is opened', { skip }, async (t) => {
  const w = await world(t)
  await writeFile(join(w.base, 'state', 'panes', `${w.pid}.json`), JSON.stringify({ pid: w.pid, procStart: aliveProcStartFreshSync(w.pid), socket: join(w.base, 'dead.sock'), paste: true }))
  assert.equal((await sendKeysToSession([w.dir], w.sid, 'x', free)).ok, true)
  await settle()
  assert.equal(w.typed(), 'x\r')
})

test('★★★ dismissDialog: one ESC, only while it waits, never under a card, not twice', { skip }, async (t) => {
  const w = await world(t, 'waiting')
  assert.deepEqual(await dismissDialog([w.dir], w.sid, { hasPendingApproval: () => true }), { ok: false, reason: 'pending-approval' })
  await w.index('busy')
  assert.deepEqual(await dismissDialog([w.dir], w.sid, free), { ok: false, reason: 'not-waiting' })
  assert.equal(existsSync(join(w.base, 'args')), false, 'a view was opened for nothing')
  await w.index('waiting')
  // the text route stays shut while it waits
  assert.equal((await sendKeysToSession([w.dir], w.sid, '1', free)).reason, 'waiting')
  assert.deepEqual(await dismissDialog([w.dir], w.sid, free), { ok: true })
  assert.deepEqual(await dismissDialog([w.dir], w.sid, free), { ok: false, reason: 'too-soon' })
  await settle()
  assert.equal(w.typed(), '\x1b')
})

test('★★★ dismissDialog: the session moved on while the view opened ⇒ no key', { skip }, async (t) => {
  const w = await world(t, 'waiting')
  const r = await dismissDialog([w.dir], w.sid, free, async () => (await w.index('busy'), '/nowhere'))
  assert.deepEqual(r, { ok: false, reason: 'not-waiting' })
})

test('★★★ dismissDialog: never for a session on the PC (its dialog is there to be answered)', { skip }, async (t) => {
  const w = await world(t, 'waiting')
  await writeFile(join(w.dir.dir, 'sessions', `${w.pid}.json`), JSON.stringify({ pid: w.pid, sessionId: w.sid, kind: 'interactive', status: 'waiting', procStart: aliveProcStartFreshSync(w.pid) }))
  assert.deepEqual(await dismissDialog([w.dir], w.sid, free), { ok: false, reason: 'not-waiting' })
})

test("★ a view ending late does not take back another one's announcement", { skip }, async (t) => {
  const w = await world(t)
  assert.equal((await sendKeysToSession([w.dir], w.sid, 'x', free)).ok, true)
  const pane = join(w.base, 'state', 'panes', `${w.pid}.json`)
  const other = JSON.stringify({ ...JSON.parse(readFileSync(pane, 'utf8')), socket: '/another.sock' })
  await writeFile(pane, other)
  process.kill(Number(spawnSync('pgrep', ['-f', `bg_view.py --pid ${w.pid} `], { encoding: 'utf8' }).stdout.trim()))
  await settle(1500)
  assert.equal(readFileSync(pane, 'utf8'), other)
})

test('★ the command that opens a background session on the PC (its id is known only to its own profile)', () => {
  const home = '/home/user'
  assert.equal(attachCommand('1a2b3c4d', undefined, home), 'claude attach 1a2b3c4d')
  assert.equal(attachCommand('1a2b3c4d', '/home/user/.claude-b', home), 'CLAUDE_CONFIG_DIR=~/.claude-b claude attach 1a2b3c4d')
  assert.equal(attachCommand('1a2b3c4d', '/srv/claude', home), 'CLAUDE_CONFIG_DIR=/srv/claude claude attach 1a2b3c4d')
  // ⚠️ It is pasted into a shell: anything unusual is quoted, and an id in another form is not shown at all
  assert.equal(attachCommand('1a2b3c4d', "/home/user/my $(x) o'c", home), "CLAUDE_CONFIG_DIR='/home/user/my $(x) o'\\''c' claude attach 1a2b3c4d")
  for (const bad of [undefined, '', '1a2b3c4', '1a2b3c4d; id', '-x']) assert.equal(attachCommand(bad, undefined, home), undefined)
})

test('★ the pasted command names the right directory and runs `claude attach`', { skip: spawnSync('bash', ['--version']).status !== 0 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nyan-attach-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await writeFile(join(home, 'claude'), '#!/bin/sh\nprintf "%s|%s" "$CLAUDE_CONFIG_DIR" "$*"\n', { mode: 0o755 })
  for (const dir of [join(home, '.claude-b'), join(home, "it's $(touch no) `x`")]) {
    const r = spawnSync('bash', ['-c', attachCommand('1a2b3c4d', dir, home)!], { cwd: home, env: { HOME: home, PATH: `${home}:/usr/bin:/bin` }, encoding: 'utf8' })
    assert.equal(r.stdout, `${dir}|attach 1a2b3c4d`)
  }
  assert.equal(existsSync(join(home, 'no')), false)
})
