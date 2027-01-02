// Starting an agy from the phone and ending it (`agy/start.ts` / `endAgy`) with a stand-in for `agy`: the real relay, the
// real hidden terminal, and a program that leaves the same traces as agy (status file, record, lock).
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import type { Identity } from '../auth.ts'
import { folderId } from '../claude/start.ts'
import { outlivesUs } from '../claude/background.ts'
import { loadConfig } from '../config.ts'
import { HttpError, type Ctx } from '../router.ts'
import { agyCommand } from '../routes/command.ts'
import { health } from '../routes/health.ts'
import { sessionDismiss, startOptions, startRoute } from '../routes/start.ts'
import { defaultAgyKeysDeps, endAgy } from './keys.ts'
import { agyRows, conversationOf } from './sessions.ts'
// @ts-expect-error — plain .mjs (no types)
import { buildWrapper } from '../../../scripts/install-relay.mjs'
import { agyStart, agyStartable, lastUsedIn, readAgySettings, realAgy } from './start.ts'

const SECRET = 'the plan nobody may read'
const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout?.trim()
const skip = process.platform !== 'linux' || !python ? 'needs Linux and python3' : false

interface World {
  base: string
  folder: string
  argv: () => string[]
  pids: () => number[]
}

async function world(t: TestContext, over: { start?: unknown; settings?: object; folder?: string } = {}): Promise<World> {
  const base = await mkdtemp(join(tmpdir(), 'nyan-agystart-'))
  const keep = ['NYAN_REMOTE_STATE_DIR', 'NYAN_REMOTE_CLAUDE_BIN', 'NYAN_REMOTE_AGY_BIN', 'HOME'].map((k) => [k, process.env[k]] as const)
  const state = join(base, 'state')
  const home = join(base, 'home')
  const work = join(base, over.folder ?? 'work')
  const agy = join(home, '.gemini', 'antigravity-cli')
  Object.assign(process.env, { NYAN_REMOTE_STATE_DIR: state, NYAN_REMOTE_CLAUDE_BIN: '/nonexistent', NYAN_REMOTE_AGY_BIN: join(base, 'agy'), HOME: home })
  for (const d of [join(state, 'panes'), join(state, 'agy'), join(agy, 'presence'), work]) await mkdir(d, { recursive: true, mode: 0o700 })
  await writeFile(join(state, 'config.json'), JSON.stringify({ allowedLogins: [], hookToken: 'x'.repeat(40), configDirs: [], ...(over.start ? { start: over.start } : {}) }))
  await writeFile(
    join(agy, 'settings.json'),
    JSON.stringify({ trustedWorkspaces: [work, join(base, 'gone'), 'relative'], statusLine: { type: 'command', command: "'/x/hooks/agy-statusline.sh'" }, ...over.settings }),
  )
  // ⚠️ The interpreter's own path, not `env`: the process must be called `agy` (`isAgyProcess`)
  await writeFile(
    join(base, 'agy'),
    `#!${python}
import json,os,signal,sys,time,uuid
base=${JSON.stringify(base)}; text=sys.argv[-1]
open(base+'/argv','w').write(json.dumps({'argv':sys.argv[1:],'cwd':os.getcwd(),'tty':os.isatty(0) and os.isatty(1)}))
open(base+'/pids','a').write(str(os.getpid())+'\\n')
n=[0]
def term(*_):
    n[0]+=1
    if 'DEAF' not in text or n[0]>1: os._exit(0)
signal.signal(signal.SIGTERM,term)
if 'STUCK' in text:
    for sig in (signal.SIGHUP,signal.SIGTERM): signal.signal(sig,signal.SIG_IGN)
if 'QUIT' in text: sys.exit(3)
if 'STUCK' not in text:
    c=str(uuid.uuid4()); g=os.environ['HOME']+'/.gemini/antigravity-cli'; s=os.environ['NYAN_REMOTE_STATE_DIR']+'/agy/'
    lock=open(g+'/presence/'+c+'.lock','w')
    log=g+'/brain/'+c+'/.system_generated/logs'; os.makedirs(log)
    open(log+'/transcript_full.jsonl','w').write(json.dumps({'type':'USER_INPUT','step_index':0,'content':'<USER_REQUEST>hi</USER_REQUEST>'})+'\\n')
    time.sleep(0.3)
    body=json.dumps({'nyanPid':os.getpid(),'nyanBusyAt':0,'input':{'conversation_id':c,'cwd':os.getcwd(),'agent_state':'idle','version':'1.6.7'}})
    for name in ('session-'+c,'pid-'+str(os.getpid())):
        open(s+name+'.tmp','w').write(body); os.rename(s+name+'.tmp',s+name+'.json')
        if 'OLD' in text: os.utime(s+name+'.json',(1e9,1e9))
while True: time.sleep(0.05)
`,
    { mode: 0o755 },
  )
  await loadConfig()
  const pids = (): number[] => {
    try {
      return readFileSync(join(base, 'pids'), 'utf8').trim().split('\n').map(Number)
    } catch {
      return []
    }
  }
  t.after(async () => {
    for (const p of pids()) if (alive(p)) process.kill(p, 'SIGKILL')
    for (const [k, v] of keep) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await until(() => pids().every((p) => !alive(p)))
    await new Promise((r) => setTimeout(r, 200))
    await rm(base, { recursive: true, force: true })
  })
  return { base, folder: folderId(work), pids, argv: () => JSON.parse(readFileSync(join(base, 'argv'), 'utf8')) }
}

/** ⚠️ A zombie has ended */
const alive = (pid: number): boolean => {
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'))
  } catch {
    return false
  }
}
async function until(f: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 30))
  assert.ok(f(), 'did not happen in time')
}
const post = (body: unknown): Ctx => {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { 'content-type': 'application/json' } })
  return { req, res: {}, params: {}, url: new URL('http://127.0.0.1/start'), identity: { via: 'device', deviceId: 'abcdefghijkl' } as unknown as Identity } as unknown as Ctx
}
const status = async (p: Promise<unknown>): Promise<number> => p.then(() => 200, (e: unknown) => (e instanceof HttpError ? e.status : 599))
const cannot = !outlivesUs() ? 'no systemd scope here' : false

test('★★★ the phone starts one: in the picked folder, in auto, on a terminal; its row is reachable; ending it ends the process', { skip: skip || cannot }, async (t) => {
  const w = await world(t)
  assert.ok((await health()).features?.includes('start-session'), 'agy alone is enough for the button')
  assert.deepEqual((await startOptions()).tools.map((x) => [x.tool, x.accounts.map((a) => [a.account, a.folders.map((f) => f.name)])]), [['agy', [['agy', ['work']]]]], 'a folder that is gone is not offered')
  const lines: string[] = []
  t.mock.method(console, 'log', (s: string) => lines.push(s))
  const text = `-x ${SECRET} \${HOME}\nsecond line`
  const res = await startRoute(post({ tool: 'agy', account: 'agy', folder: w.folder, text }))
  assert.match(res.sessionId ?? '', /^agy-/)
  assert.deepEqual(w.argv(), { argv: ['--mode', 'auto', '--settings', '{"showFeedbackSurvey":false}', '-i', text], cwd: join(w.base, 'work'), tty: true } as never)
  assert.ok(lines.some((l) => /started.*tool=agy.*by=device:abcdefgh/.test(l)), lines.join('\n'))
  assert.ok(!lines.join('\n').includes(SECRET))

  const row = (await agyRows('pc-a')).find((r) => r.sessionId === res.sessionId)
  assert.deepEqual([row?.background, row?.sendRoute, row?.live], [true, 'keys', true])
  const ended = await agyCommand(res.sessionId!, 'exit')
  assert.equal(ended?.attach, `agy --conversation=${conversationOf(res.sessionId!)}`)
  await until(() => !alive(w.pids()[0]!))
  // ★ Nothing of it stays: the announcement is taken back
  await until(() => readdirSync(join(w.base, 'state', 'panes')).length === 0)
  assert.equal(await status(agyCommand(res.sessionId!, 'exit') as Promise<unknown>), 409, 'not open any more')
})

test('★★★ no conversation in time (a sign-in or trust screen) ⇒ told as not started, and nothing stays open', { skip: skip || cannot }, async (t) => {
  const w = await world(t)
  const lines: string[] = []
  t.mock.method(console, 'log', (s: string) => lines.push(s))
  assert.deepEqual(await agyStart('agy', w.folder, `STUCK ${SECRET}`, 1500), { ok: false, reason: 'failed' })
  assert.equal(w.pids().length, 1)
  // ★ Also one that takes no signal (agy does not in its first second), with its relay and what that announced
  await until(() => !alive(w.pids()[0]!))
  await until(() => readdirSync(join(w.base, 'state', 'panes')).length === 0)
  await until(() => spawnSync('pgrep', ['-f', `${w.base}/[a]gy`]).status === 1)
  assert.ok(!lines.join('\n').includes(SECRET))
  // one that ends by itself is not waited for
  const at = Date.now()
  assert.deepEqual(await agyStart('agy', w.folder, 'QUIT', 15_000), { ok: false, reason: 'failed' })
  assert.ok(Date.now() - at < 10_000)
})

test('★★★ refused before anything runs: another folder or profile, a command, off, a status line that is not ours', { skip: skip || cannot }, async (t) => {
  const w = await world(t)
  const ok = { tool: 'agy', account: 'agy', folder: w.folder, text: 'hi' }
  for (const over of [{ text: '/exit' }, { text: '!ls' }, { text: ' ' }]) assert.equal(await status(startRoute(post({ ...ok, ...over }))), 400)
  for (const over of [{ folder: join(w.base, 'work') }, { folder: folderId(w.base) }, { account: '.claude' }]) assert.equal(await status(startRoute(post({ ...ok, ...over }))), 409)
  await writeFile(join(w.base, 'state', 'config.json'), JSON.stringify({ allowedLogins: [], hookToken: 'x'.repeat(40), configDirs: [], start: { enabled: false } }))
  assert.deepEqual(await agyStart('agy', w.folder, 'hi'), { ok: false, reason: 'off' })
  assert.equal(await status(startRoute(post(ok))), 403)
  await writeFile(join(w.base, 'home', '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ trustedWorkspaces: [join(w.base, 'work')] }))
  assert.equal(await agyStartable(), false)
  assert.deepEqual(await agyStart('agy', w.folder, 'hi'), { ok: false, reason: 'failed' })
  assert.deepEqual(w.pids(), [])
})

test('★★★ endAgy: the signal is sent again when the first is ignored; a process that is not that agy is never signalled', { skip: skip || cannot }, async (t) => {
  const w = await world(t)
  const res = await agyStart('agy', w.folder, 'DEAF')
  assert.ok(res.ok)
  const conv = conversationOf(res.sessionId)!
  const signalled: number[] = []
  // ⚠️ After a first signal without effect, its pid belongs to something else, or the PC moved it to another conversation:
  //    no second one
  const deps = defaultAgyKeysDeps()
  const note = (p: number) => void signalled.push(p)
  const reused = { ...deps, aliveProcStart: (p: number) => (signalled.length > 0 ? 'another' : deps.aliveProcStart(p)) }
  assert.deepEqual(await endAgy(conv, reused, note, 2300), { ok: false, reason: 'not-ended' })
  assert.deepEqual(signalled, w.pids())
  signalled.length = 0
  const moved = { ...deps, locksOf: () => (signalled.length > 0 ? ['00000000-0000-4000-8000-000000000000'] : [conv]) }
  assert.deepEqual(await endAgy(conv, moved, note, 2300), { ok: false, reason: 'not-ended' })
  assert.deepEqual(signalled, w.pids())
  // and none at all when it moves while it is looked up (its lock first), when it is so from the start, or too late
  signalled.length = 0
  let asked = 0
  const moving = { ...deps, locksOf: () => (++asked > 1 ? ['00000000-0000-4000-8000-000000000000'] : [conv]) }
  assert.deepEqual(await endAgy(conv, moving, note), { ok: false, reason: 'unverified' })
  assert.equal(asked, 2)
  assert.equal((await endAgy(conv, { ...deps, aliveProcStart: () => 'another' }, note)).ok, false)
  assert.equal((await endAgy(conv, deps, note, 0)).ok, false)
  assert.deepEqual(signalled, [])
  assert.deepEqual(await endAgy(conv), { ok: true })
  await until(() => !alive(w.pids()[0]!))
})

test('★★★ without the relay nothing runs: nobody could reach it (`relay.py --start` does not fail open)', { skip }, async (t) => {
  const w = await world(t)
  const relay = new URL('../../../scripts/relay.py', import.meta.url).pathname
  const run = (env: NodeJS.ProcessEnv, ...args: string[]) =>
    spawnSync('python3', ['-c', 'import os,pty,sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))', 'python3', relay, ...args, '--', join(w.base, 'agy'), '-i', 'QUIT'], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 10_000 }).status
  assert.equal(run({ NYAN_REMOTE_NO_RELAY: '1' }, '--start', 'ID'), 1)
  assert.equal(run({}, '--start', 'ID', '--sock', join(w.base, 'nowhere', 's.sock')), 1)
  assert.deepEqual(w.pids(), [], 'it never ran')
  // the daily path is as it was: started directly
  assert.equal(run({ NYAN_REMOTE_NO_RELAY: '1' }), 3)
  assert.equal(w.pids().length, 1)
})

/** The real relay with one of its calls replaced: `body` is Python, run before it */
function relayWith(w: World, body: string, text: string): string {
  const relay = new URL('../../../scripts/relay.py', import.meta.url).pathname
  const code = `import os,runpy,select,sys,termios,tty\n${body}\nsys.argv=sys.argv[1:]\nrunpy.run_path(sys.argv[0],run_name='__main__')`
  const res = spawnSync('python3', ['-c', 'import pty,sys; pty.spawn(sys.argv[1:])', 'python3', '-c', code, relay, '--start', 'ID', '--', join(w.base, 'agy'), '-i', text], { timeout: 10_000, encoding: 'utf8' })
  assert.match(res.stdout, /replaced/, 'the replaced call was reached')
  return res.stdout
}

test('★★★ however the relay ends, the agy it started does not stay', { skip }, async (t) => {
  const w = await world(t)
  // ★ The loop breaks off once agy runs
  relayWith(
    w,
    `real=select.select
def gone(*a):
    if os.path.exists(${JSON.stringify(join(w.base, 'pids'))}): print('replaced',flush=True); raise RuntimeError('gone')
    return real(*a)
select.select=gone`,
    'STUCK',
  )
  assert.equal(w.pids().length, 1, 'it ran')
  await until(() => !alive(w.pids()[0]!))
})

test('★★ once it was waited for, no more signals to its pid', { skip }, async (t) => {
  const w = await world(t)
  const out = relayWith(
    w,
    `print('replaced',flush=True)
kill=os.kill
def seen(pid,sig):
    print('SIGNAL',flush=True)
    return kill(pid,sig)
os.kill=seen`,
    'QUIT',
  )
  assert.equal(w.pids().length, 1, 'it ran')
  assert.doesNotMatch(out, /SIGNAL/)
})

test('★★★ it does not even begin until the phone can find it: its terminal gone, or no announcement possible', { skip }, async (t) => {
  const w = await world(t)
  relayWith(w, `def gone(*_): print('replaced',flush=True); raise termios.error(5,'gone')\ntty.setraw=gone`, 'QUIT')
  assert.deepEqual(w.pids(), [])
  // (its start time not readable: the agent could never tell it is that process)
  relayWith(
    w,
    `real=open
import builtins
def no(path,*a,**k):
    if str(path).startswith('/proc/') and str(path).endswith('/stat') and 'self' not in str(path): print('replaced',flush=True); raise OSError(2,'gone')
    return real(path,*a,**k)
builtins.open=no`,
    'QUIT',
  )
  assert.deepEqual(w.pids(), [])
  await rm(join(w.base, 'state', 'panes'), { recursive: true })
  await writeFile(join(w.base, 'state', 'panes'), '')
  // ★ Seen at the gate itself: the signal that follows can be faster than the program
  const out = relayWith(
    w,
    `print('replaced',flush=True)
write=os.write
def seen(fd,data):
    if data==b'+': print('OPENED',flush=True)
    return write(fd,data)
os.write=seen`,
    'QUIT',
  )
  assert.doesNotMatch(out, /OPENED/)
  assert.deepEqual(w.pids(), [])
})

test('★★ an earlier agy with the same pid is not taken for the new one', { skip: skip || cannot }, async (t) => {
  const w = await world(t)
  // ★ The pid is not known before: the stand-in writes the old file itself, dated back
  assert.deepEqual(await agyStart('agy', w.folder, 'OLD', 2500), { ok: false, reason: 'failed' })
  assert.equal(w.pids().length, 1, 'it ran')
})

test('★★ an agy opened on the PC is no background row, and can be ended too', { skip }, async (t) => {
  const w = await world(t)
  const relay = new URL('../../../scripts/relay.py', import.meta.url).pathname
  const pc = spawn('python3', ['-c', 'import pty,sys; pty.spawn(sys.argv[1:])', 'python3', relay, '--', join(w.base, 'agy'), '-i', 'hi'], { cwd: join(w.base, 'work'), stdio: 'ignore' })
  t.after(() => pc.kill())
  let rows = await agyRows('pc-a')
  for (let i = 0; i < 100 && rows[0]?.sendRoute === undefined; i++) {
    await new Promise((r) => setTimeout(r, 50))
    rows = await agyRows('pc-a')
  }
  assert.deepEqual([rows.length, rows[0]?.background, rows[0]?.sendRoute], [1, undefined, 'keys'])
  assert.equal((await agyCommand(rows[0]!.sessionId, 'exit'))?.ok, true)
  await until(() => !alive(w.pids()[0]!))
})

test('★ settings and history: only trusted absolute folders; only the folder and the time are taken from the history', () => {
  assert.deepEqual(readAgySettings(null), { folders: [], relayed: false })
  assert.deepEqual(readAgySettings({ trustedWorkspaces: ['/a', '/a', 'b', 3], statusLine: { command: 'agy-statusline.sh', enabled: false } }), { folders: ['/a'], relayed: false })
  const used = lastUsedIn(['{"cut', '{"display":"x","workspace":"/a","timestamp":2000}', '{"workspace":"/a","timestamp":1000}', '{"workspace":"/b","timestamp":9e99}', 'null', '{"workspace":"/c"}'].join('\n'))
  assert.deepEqual([...used], [['/a', '1970-01-01T00:00:02.000Z']])
})

test('★★ the real agy, never our own shim', { skip }, async (t) => {
  const w = await world(t)
  delete process.env.NYAN_REMOTE_AGY_BIN
  const path = process.env.PATH
  t.after(() => (process.env.PATH = path))
  // ★ As the installer writes it, and not in this state directory
  const shim = join(w.base, 'elsewhere', 'bin')
  const real = join(w.base, 'home', '.local', 'bin')
  for (const d of [shim, real]) {
    await mkdir(d, { recursive: true })
    await writeFile(join(d, 'agy'), d === shim ? buildWrapper({ real: '/r/agy', relay: '/r/relay.py', name: 'agy' }) : '#!/bin/sh\n', { mode: 0o755 })
  }
  process.env.PATH = shim
  assert.equal(realAgy(), join(real, 'agy'))
  // also when it was named as the real one
  process.env.NYAN_REMOTE_AGY_BIN = join(shim, 'agy')
  assert.equal(realAgy(), undefined)
})

test('★ "Deny and close" is Claude\'s: an agy row is refused (an older app offers it)', async () => {
  const ctx = { params: { id: 'agy-00000000-0000-4000-8000-000000000000' } } as unknown as Ctx
  await assert.rejects(sessionDismiss(ctx), (e) => e instanceof HttpError && e.status === 400)
})
