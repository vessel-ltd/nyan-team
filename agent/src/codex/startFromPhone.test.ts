// Starting a Codex conversation from the phone, from the route down to a stand-in daemon (`codexStart` / docs/CODEX.md §8).
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import type { Identity } from '../auth.ts'
import { folderId } from '../claude/start.ts'
import type { StartOptions } from '../../../shared/types.ts'
import { loadConfig } from '../config.ts'
import { HttpError, type Ctx } from '../router.ts'
import { health } from '../routes/health.ts'
import { codexCommand } from '../routes/command.ts'
import { startCodexRoute, startOptions, startRoute } from '../routes/start.ts'
import type { DaemonDeps } from './daemon.ts'
import type { runClaude } from '../claude/background.ts'
import { launchCodex, type LaunchResult } from './launch.ts'
import { codexResumeCommand, codexRows, startCodex, stopCodex } from './run.ts'

const ID = '01a2cc99-d2c7-7690-a751-fc8913218d1e'
const SECRET = 'the plan nobody may read'

async function world(t: TestContext, opts: { enabled?: boolean; daemon?: boolean; home?: boolean; launch?: (up: () => void) => Promise<LaunchResult>; canLaunch?: boolean } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'nyan-codexstart-'))
  const keep = ['NYAN_REMOTE_STATE_DIR', 'NYAN_REMOTE_CLAUDE_BIN'].map((k) => [k, process.env[k]] as const)
  process.env['NYAN_REMOTE_STATE_DIR'] = join(base, 'state')
  // ⚠️ No `claude` on this PC: Codex must not need it
  process.env['NYAN_REMOTE_CLAUDE_BIN'] = join(base, 'no-claude')
  for (const d of ['state', 'trusted', 'other']) mkdirSync(join(base, d))
  if (opts.home !== false) mkdirSync(join(base, '.codex'))
  const setting = (enabled: boolean): void => writeFileSync(join(base, 'state', 'config.json'), JSON.stringify({ allowedLogins: [], hookToken: 'x'.repeat(40), configDirs: [], start: { enabled } }))
  setting(opts.enabled ?? true)
  await loadConfig()
  const asked: { method: string; params: Record<string, unknown> }[] = []
  const threads = new Map<string, Record<string, unknown>>()
  const lines: ((m: string) => void)[] = []
  const tell = (method: string, params: unknown): void => lines[0]?.(JSON.stringify({ method, params }))
  const projects: Record<string, unknown> = {
    [join(base, 'trusted')]: { trust_level: 'trusted' },
    [join(base, 'other')]: { trust_level: 'untrusted' },
    [join(base, 'gone')]: { trust_level: 'trusted' },
  }
  let up = opts.daemon !== false
  const launched: string[] = []
  const deps: DaemonDeps = {
    look: async () => (!up ? { type: 'absent' } : { type: 'present', ageMs: 60_000, key: 'a' }),
    connect: async (_p, onMessage) => {
      lines.push(onMessage)
      let end: () => void = () => undefined
      const closed = new Promise<{ reason: 'local' }>((r) => (end = () => (lines.splice(lines.indexOf(onMessage), 1), r({ reason: 'local' }))))
      return {
        closed,
        close: () => end(),
        send: async (text) => {
          const m = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> }
          if (m.id === undefined) return
          const p = m.params ?? {}
          asked.push({ method: m.method, params: p })
          let result: unknown = {}
          if (m.method === 'thread/loaded/list') result = { data: [...threads.keys()], nextCursor: null }
          if (m.method === 'thread/read') result = { thread: threads.get(String(p.threadId)) ?? { id: p.threadId, status: { type: 'notLoaded' } } }
          if (m.method === 'config/read') result = { config: { projects } }
          if (m.method === 'thread/start') {
            const thread = {
              id: ID, parentThreadId: null, preview: '', ephemeral: false, updatedAt: 1000, status: { type: 'idle' }, cwd: p.cwd,
              cliVersion: '0.180.0', threadSource: p.threadSource, gitInfo: null, name: null, path: null,
            }
            threads.set(ID, thread)
            result = { thread }
            queueMicrotask(() => tell('thread/started', { thread }))
          }
          if (m.method === 'thread/archive') {
            threads.delete(String(p.threadId))
            queueMicrotask(() => tell('thread/status/changed', { threadId: p.threadId, status: { type: 'notLoaded' } }))
          }
          queueMicrotask(() => onMessage(JSON.stringify({ id: m.id, result })))
        },
      }
    },
    sleep: () => new Promise((r) => setImmediate(r)),
    now: () => 0,
    random: () => 0,
  }
  const run = async (): Promise<void> => {
    const said: string[] = []
    startCodex(undefined, { machine: 'pc-a', version: '1', deps, home: base, env: {}, hooks: { log: (l) => said.push(l) },
      canLaunch: () => opts.canLaunch ?? true,
      launch: async (dir) => (launched.push(dir), (opts.launch ?? (async (on) => (on(), 'ok')))(() => (up = true))) })
    const want = opts.daemon === false ? 'no-daemon' : ': connected'
    for (let i = 0; i < 2000 && !said.some((l) => l.endsWith(want)); i++) await new Promise((r) => setImmediate(r))
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
  }
  await run()
  t.after(() => {
    stopCodex()
    for (const [k, v] of keep) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(base, { recursive: true, force: true })
  })
  return { base, asked, launched, setting, run, folder: folderId(join(base, 'trusted')), file: join(base, 'state', 'codex-started.json') }
}

const post = (body: unknown): Ctx => {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { 'content-type': 'application/json' } })
  return { req, res: {}, params: {}, url: new URL('http://127.0.0.1/start'), identity: { via: 'device', deviceId: 'abcdefghijkl' } as unknown as Identity } as unknown as Ctx
}
const status = async (p: Promise<unknown>): Promise<number> => p.then(() => 200, (e: unknown) => (e instanceof HttpError ? e.status : 599))

const codexOf = (o: StartOptions) => o.tools.find((x) => x.tool === 'codex')
/** The choices once nothing is coming up any more, read as the phone does */
const settled = async (): Promise<StartOptions> => {
  for (let i = 0; i < 500; i++) {
    const o = await startOptions()
    if (!codexOf(o)?.starting) return o
    await new Promise((r) => setTimeout(r, 10))
  }
  return assert.fail('still starting')
}

test('★★★ only trusted folders that exist are offered, without their path; no claude is needed', async (t) => {
  const w = await world(t)
  assert.ok((await health()).features?.includes('start-session'))
  const { tools } = await startOptions()
  const codex = tools.find((x) => x.tool === 'codex')
  assert.deepEqual(codex?.accounts.map((a) => [a.account, a.folders.map((f) => [f.id, f.name])]), [['.codex', [[w.folder, 'trusted']]]])
  assert.ok(!('dir' in codex!.accounts[0]!.folders[0]!))
  assert.equal(codex?.note, undefined)
})

test('★★★ started: marked as the phone\'s, also after a restart of the agent; ended from the phone; the log never holds the text', async (t) => {
  const w = await world(t)
  const logs: string[] = []
  t.mock.method(console, 'log', (s: string) => logs.push(s))
  const res = await startRoute(post({ tool: 'codex', account: '.codex', folder: w.folder, text: SECRET }))
  assert.ok(res.sessionId?.endsWith(ID))
  assert.deepEqual(w.asked.filter((a) => a.method === 'thread/start').map((a) => a.params.cwd), [join(w.base, 'trusted')])
  const mine = async () => (await codexRows()).find((r) => r.sessionId === res.sessionId)
  assert.equal((await mine())?.background, true)
  assert.match((await mine())?.attach ?? '', new RegExp(`codex resume ${ID}$`))
  assert.ok(logs.some((l) => l.includes('tool=codex account=.codex by=device:abcdefgh')), logs.join('\n'))
  assert.ok(!logs.join('\n').includes(SECRET))
  await w.run()
  for (let i = 0; i < 2000 && !(await mine()); i++) await new Promise((r) => setImmediate(r))
  assert.equal((await mine())?.background, true, 'forgotten over a restart')
  const ended = await codexCommand(res.sessionId!, 'exit')
  assert.deepEqual([ended?.ok, ended?.window], [true, undefined])
  assert.ok(w.asked.some((a) => a.method === 'thread/unarchive'), 'its record is missing from the history')
  for (let i = 0; i < 200 && readFileSync(w.file, 'utf8').includes(ID); i++) await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(JSON.parse(readFileSync(w.file, 'utf8')), { v: 1, ids: [] })
})

test('★★★ ended from the phone when it was not started there: left in the archive (a window on the PC would open it again), with the command to go on', async (t) => {
  const w = await world(t)
  const res = await startRoute(post({ tool: 'codex', account: '.codex', folder: w.folder, text: 'hi' }))
  // As if it had been opened on the PC: the mark is gone with its close
  writeFileSync(w.file, JSON.stringify({ v: 1, ids: [] }))
  await w.run()
  for (let i = 0; i < 2000 && !(await codexRows()).some((r) => r.sessionId === res.sessionId); i++) await new Promise((r) => setImmediate(r))
  assert.equal((await codexRows()).find((r) => r.sessionId === res.sessionId)?.background, undefined)
  const ended = await codexCommand(res.sessionId!, 'exit')
  assert.deepEqual([ended?.ok, ended?.window], [true, true])
  assert.match(ended?.attach ?? '', new RegExp(`codex resume ${ID}$`))
  assert.ok(!w.asked.some((a) => a.method === 'thread/unarchive'))
})

test('★★★ refused before anything starts: a path, an untrusted or missing folder, another profile, a command, off', async (t) => {
  const w = await world(t)
  const ok = { tool: 'codex', account: '.codex', folder: w.folder, text: 'hi' }
  for (const over of [{ folder: join(w.base, 'trusted') }, { folder: folderId(join(w.base, 'other')) }, { folder: folderId(join(w.base, 'gone')) }, { account: '.codex-2' }]) {
    assert.equal(await status(startRoute(post({ ...ok, ...over }))), 409, JSON.stringify(over))
  }
  for (const text of ['/quit', ' !ls', '']) assert.equal(await status(startRoute(post({ ...ok, text }))), 400, text)
  w.setting(false)
  assert.equal(await status(startRoute(post(ok))), 403)
  assert.equal(await status(startOptions()), 403)
  assert.ok(!(await health()).features?.includes('start-session'))
  assert.ok(!w.asked.some((a) => a.method === 'thread/start'))
})

test('★★ Codex not opened since the PC started: said in the list and when starting; no Codex at all: not offered', async (t) => {
  const w = await world(t, { daemon: false })
  const { tools } = await startOptions()
  assert.match(tools.find((x) => x.tool === 'codex')?.note ?? '', /codex/)
  assert.equal(await status(startRoute(post({ tool: 'codex', account: '.codex', folder: w.folder, text: 'hi' }))), 409)
})

test('★★★ Codex not running: started only by the press for it (never by looking at the choices), once for two presses; its folders are then offered', async (t) => {
  // ⚠️ Takes a while, as the real one does (about 1.5 s): at once, a loaded PC had the second press come after it
  const w = await world(t, { daemon: false, launch: (on) => new Promise((r) => setTimeout(() => (on(), r('ok')), 500)) })
  await startOptions()
  assert.ok((await health()).features?.includes('codex-launch'))
  assert.deepEqual(w.launched, [], 'started without being asked')
  for (const o of await Promise.all([startCodexRoute(post({})), startCodexRoute(post({}))])) assert.deepEqual([codexOf(o)?.starting, typeof codexOf(o)?.note], [true, 'string'])
  const up = await settled()
  assert.deepEqual([codexOf(up)?.note, codexOf(up)?.accounts[0]?.folders[0]?.id], [undefined, w.folder])
  assert.deepEqual(w.launched, [join(w.base, '.codex')])
  await startCodexRoute(post({}))
  assert.equal(w.launched.length, 1, 'started again while it runs')
})

test('★★★ off on the PC: Codex is not started from the phone either, and the button is not offered', async (t) => {
  const w = await world(t, { daemon: false, enabled: false })
  assert.equal(await status(startCodexRoute(post({}))), 403)
  assert.ok(!(await health()).features?.includes('codex-launch'))
  assert.deepEqual(w.launched, [])
})

test('★★★ where it would end with the next update of nyan (no systemd scope): refused by the PC too, whatever the phone shows', async (t) => {
  const w = await world(t, { daemon: false, canLaunch: false })
  assert.ok(!(await health()).features?.includes('codex-launch'))
  assert.equal(await status(startCodexRoute(post({}))), 409)
  assert.deepEqual(w.launched, [])
})

test('★★ Codex that does not start: the reason is in the choices; while it is coming up, also after the command ended, a press starts nothing', async (t) => {
  for (const [res, words] of [['no-codex', /not found|見つかりません/], ['failed', /Could not start|起動できません/]] as const) {
    const w = await world(t, { daemon: false, launch: async () => res })
    await startCodexRoute(post({}))
    assert.match(codexOf(await settled())?.note ?? '', words)
    // Pressed again: tried again
    await startCodexRoute(post({}))
    assert.equal(w.launched.length, 2)
  }
  // The command ended, the socket is not there yet
  const w = await world(t, { daemon: false, launch: async () => 'ok' })
  for (let i = 0; i < 3; i++) assert.equal(codexOf(await startCodexRoute(post({})))?.starting, true)
  assert.equal(w.launched.length, 1, 'one press started it twice')
  t.mock.method(Date, 'now', ((real) => () => real() + 21_000)(Date.now))
  assert.match(codexOf(await startOptions())?.note ?? '', /Could not start|起動できません/)
})

test('★★★ launchCodex: Codex\'s own start command, by the person\'s own shell, without our variables; the home is never part of the script', async (t) => {
  process.env['CLAUDE_CODE_TEST'] = '1'
  t.after(() => delete process.env['CLAUDE_CODE_TEST'])
  const runs: { cmd: readonly string[]; env: NodeJS.ProcessEnv }[] = []
  const as = (code: number): typeof runClaude => async (cmd, o) => (runs.push({ cmd, env: o.env }), { ok: code === 0, code, timedOut: false, output: '' })
  assert.equal(await launchCodex('/h/.codex', as(0), '/h', '/bin/zsh'), 'ok')
  assert.equal(await launchCodex("/h/it's; x/.codex", as(127), '/h', '/usr/bin/fish'), 'no-codex')
  assert.equal(await launchCodex('/h/.codex', as(1), '/h', '/bin/tcsh'), 'failed')
  const end = 'codex app-server daemon start'
  assert.deepEqual(runs.map((r) => [r.cmd.slice(-3), r.env['NYAN_CODEX_HOME']]), [
    [['/bin/zsh', '-lic', `cd; exec env -u NYAN_CODEX_HOME -u CODEX_HOME ${end}`], undefined],
    // ⚠️ fish too: codex may be on its PATH only
    [['/usr/bin/fish', '-lic', `cd; exec env -u NYAN_CODEX_HOME CODEX_HOME="$NYAN_CODEX_HOME" ${end}`], "/h/it's; x/.codex"],
    [['/bin/bash', '-lic', `cd; exec env -u NYAN_CODEX_HOME -u CODEX_HOME ${end}`], undefined],
  ])
  assert.ok(!Object.keys(runs[0]!.env).some((k) => /^(NYAN_REMOTE_|CLAUDE_CODE_)/.test(k)), 'the server would keep our variables for every Codex on this PC')
})

test('no Codex on this PC: not offered', async (t) => {
  await world(t, { home: false, daemon: false })
  const tools = await startOptions().then((o) => o.tools, () => [])
  assert.equal(tools.find((x) => x.tool === 'codex'), undefined)
})

test('★ codexResumeCommand: the default home as it is, another one named; only a thread id is ever pasted', () => {
  assert.equal(codexResumeCommand(ID, '/h/.codex', '/h'), `codex resume ${ID}`)
  assert.equal(codexResumeCommand(ID, '/h/work/.codex', '/h'), `CODEX_HOME=~/work/.codex codex resume ${ID}`)
  assert.equal(codexResumeCommand(ID, "/h/a b'c", '/h'), `CODEX_HOME='/h/a b'\\''c' codex resume ${ID}`)
  assert.equal(codexResumeCommand('x; rm -rf ~', '/h/.codex', '/h'), undefined)
})
