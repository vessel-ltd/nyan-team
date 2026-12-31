// Starting a session from the phone (`start.ts`), with a `claude` of our own: no real one is started.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { config, inspectConfig, loadConfig, rememberLogin, saveStartEnabled, startSetting, validateStartConfig } from '../config.ts'
import { configDirVar, hasOwnScope, ownScope, runClaude, systemdVersion } from './background.ts'
import type { ConfigDir } from './configDirs.ts'
import { claudeArgs, folderId, loginShell, parseJobId, startAccounts, startSession, startUnavailable, trustedFolders } from './start.ts'

async function world(t: TestContext, start: unknown = { enabled: true }): Promise<{ base: string; dir: ConfigDir; good: string }> {
  const base = await mkdtemp(join(tmpdir(), 'nyan-start-'))
  const prev = { s: process.env.NYAN_REMOTE_STATE_DIR, c: process.env.NYAN_REMOTE_CLAUDE_BIN }
  process.env.NYAN_REMOTE_STATE_DIR = join(base, 'state')
  process.env.NYAN_REMOTE_CLAUDE_BIN = join(base, 'claude')
  await writeFile(join(base, 'claude'), '#!/bin/sh\n', { mode: 0o755 })
  await mkdir(join(base, 'state'))
  await writeFile(join(base, 'state', 'config.json'), JSON.stringify({ allowedLogins: [], hookToken: 'x', ...(start === null ? {} : { start }) }))
  const dir: ConfigDir = { account: '.claude-x', dir: join(base, '.claude-x'), projectsDir: join(base, '.claude-x', 'projects') }
  const good = join(base, 'good')
  await mkdir(join(dir.projectsDir, good.replace(/[^A-Za-z0-9]/g, '-')), { recursive: true })
  await mkdir(good)
  await mkdir(join(base, 'untrusted'))
  await writeFile(
    join(dir.dir, '.claude.json'),
    JSON.stringify({
      pad: 'x'.repeat(1100),
      projects: { [good]: { hasTrustDialogAccepted: true }, [join(base, 'untrusted')]: { hasTrustDialogAccepted: false }, [join(base, 'gone')]: { hasTrustDialogAccepted: true } },
    }),
  )
  await loadConfig()
  t.after(async () => {
    for (const [k, v] of [['NYAN_REMOTE_STATE_DIR', prev.s], ['NYAN_REMOTE_CLAUDE_BIN', prev.c]] as const) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(base, { recursive: true, force: true })
  })
  return { base, dir, good }
}

test('★★★ on unless config.json turns it off (2026-12-31 / user decision)', async (t) => {
  for (const start of [null, {}, { mcpConfig: '/m.json' }, { enabled: true }]) {
    await world(t, start)
    assert.notEqual(await startUnavailable(), 'off', JSON.stringify(start))
  }
  await world(t, { enabled: false })
  assert.equal(await startUnavailable(), 'off')
})

test('★★★ turning it off holds at once, in the file and in the running agent; the rest of the file stays', async (t) => {
  const { base } = await world(t, { enabled: true, mcpConfig: '/m.json' })
  const file = join(base, 'state', 'config.json')
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), later: { x: 1 } }))
  assert.equal(await saveStartEnabled(false), true)
  assert.equal(await startUnavailable(), 'off')
  const now = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual([now.start, now.later, now.hookToken], [{ enabled: false, mcpConfig: '/m.json' }, { x: 1 }, 'x'])
  // ⚠️⚠️ The agent saves the config it read at startup when a login is remembered: that must not turn it on again
  assert.equal(config().start?.enabled, true)
  await rememberLogin('me@example.com')
  assert.equal(await startUnavailable(), 'off')
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).allowedLogins, ['me@example.com'])
  assert.equal(await saveStartEnabled(true), true)
  assert.deepEqual(await startSetting(), { enabled: true, mcpConfig: '/m.json' })
})

test('★★★ turned off while the request was waiting: nothing is run', async (t) => {
  const { dir, good } = await world(t)
  await saveStartEnabled(false)
  let ran = 0
  assert.deepEqual(await startSession(dir, folderId(good), 'hi', async () => ((ran += 1), { ok: true, code: 0, timedOut: false, output: '' })), { ok: false, reason: 'off' })
  assert.equal(ran, 0)
})

test('★★★ a config.json that broke (or is gone) while running: off, and not written over', async (t) => {
  const { base } = await world(t, { enabled: false })
  const file = join(base, 'state', 'config.json')
  for (const bad of ['{ broken', JSON.stringify({ allowedLogins: [], hookToken: 'x', start: { enabled: 'false' } })]) {
    await writeFile(file, bad)
    assert.equal(await startUnavailable(), 'off')
    assert.equal(await saveStartEnabled(true), false)
    await rememberLogin(`${bad.length}@example.com`)
    assert.equal(await readFile(file, 'utf8'), bad)
  }
  await rm(file)
  assert.equal(await startUnavailable(), 'off')
  assert.equal((await inspectConfig()).kind, 'missing')
})

test('★★ broken from the start: starting sessions is off as well', async (t) => {
  const { base } = await world(t, null)
  await writeFile(join(base, 'state', 'config.json'), '{ broken')
  assert.equal((await loadConfig()).start?.enabled, false)
  assert.equal(await startUnavailable(), 'off')
  // ⚠️ Repaired under a running agent: it still refuses every request, so this stays off with it
  await writeFile(join(base, 'state', 'config.json'), JSON.stringify({ allowedLogins: [], hookToken: 'x' }))
  assert.equal(await startUnavailable(), 'off')
})

test('★★ the values `start` may hold', () => {
  assert.ok(validateStartConfig({ enabled: 'true' }))
  assert.ok(validateStartConfig({ enabled: true, mcpConfig: 'relative.json' }))
  assert.equal(validateStartConfig({ enabled: true, mcpConfig: '/a/b.json' }), null)
})

test('★★★ trustedFolders: only the literal true, only absolute paths', () => {
  assert.deepEqual(
    trustedFolders({ projects: { '/a': { hasTrustDialogAccepted: true }, '/b': { hasTrustDialogAccepted: 'yes' }, '/c': {}, rel: { hasTrustDialogAccepted: true }, '/d': null } }),
    ['/a'],
  )
  for (const bad of [null, [], { projects: [] }, { projects: 'x' }, {}]) assert.deepEqual(trustedFolders(bad), [])
})

test('★★ the list: trusted and still there; the real path is not sent beside the display one', async (t) => {
  const { dir, good } = await world(t)
  const [acc] = await startAccounts([dir])
  assert.deepEqual(acc?.folders.map((f) => f.id), [folderId(good)])
  assert.ok(!('dir' in acc!.folders[0]!))
  assert.ok(acc!.folders[0]!.lastUsed)
})

test('★★★ startSession: a folder not in the list starts nothing (a path, an untrusted one, one that is gone)', async (t) => {
  const { base, dir, good } = await world(t)
  let ran = 0
  const run = async () => ((ran += 1), { ok: true, code: 0, timedOut: false, output: '' })
  for (const f of [good, folderId(join(base, 'untrusted')), folderId(join(base, 'gone')), '']) {
    assert.deepEqual(await startSession(dir, f, 'hi', run), { ok: false, reason: 'no-folder' })
  }
  assert.equal(ran, 0)
})

test('★★★ startSession: what is run, and the session it finds', async (t) => {
  const { base, dir, good } = await world(t, { enabled: true, mcpConfig: '/m.json' })
  await mkdir(join(dir.dir, 'sessions'))
  await writeFile(join(dir.dir, 'sessions', '5.json'), JSON.stringify({ pid: 5, sessionId: 'S', kind: 'bg', jobId: '1a2b3c4d' }))
  let cmd: readonly string[] = []
  const text = '--dangerously-skip-permissions $(x) `y`'
  const res = await startSession(dir, folderId(good), text, async (c) => ((cmd = c), { ok: true, code: 0, timedOut: false, output: 'backgrounded · 1a2b3c4d\n' }))
  assert.deepEqual(res, { ok: true, jobId: '1a2b3c4d', sessionId: 'S' })
  const at = cmd.indexOf('nyan-team')
  assert.deepEqual(cmd.slice(at + 1, at + 4), [good, dir.dir, join(base, 'claude')])
  // ⚠️ The text is one argument, after `--`
  assert.deepEqual(cmd.slice(-2), ['--', text])
  assert.deepEqual(cmd.slice(cmd.indexOf('--mcp-config'), -2), ['--mcp-config', '/m.json'])
})

test('★★ the failure is told apart, and the log never has the text', async (t) => {
  const { dir, good } = await world(t)
  const lines: string[] = []
  t.mock.method(console, 'log', (s: string) => lines.push(s))
  const out = (output: string, timedOut = false) => startSession(dir, folderId(good), 'my secret plan', async () => ({ ok: false, code: 1, timedOut, output }))
  assert.deepEqual(await out('Workspace not trusted. Run `claude` in …'), { ok: false, reason: 'not-trusted' })
  assert.deepEqual(await out('error near:\n  secret pl…'), { ok: false, reason: 'failed' })
  assert.deepEqual(await out('', true), { ok: false, reason: 'unsure' })
  assert.ok(lines.length > 0 && !lines.join().includes('secret'))
})

test('★★★ claudeArgs: the permission mode is always auto (never one that skips every check), and nothing of the text is an option', () => {
  const a = claudeArgs('x')
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'auto')
  assert.ok(!a.some((x) => /dangerously|bypass/.test(x)))
  assert.deepEqual(a.slice(-2), ['--', 'x'])
})

test('parseJobId: the line of the CLI only (colours, notices around it)', () => {
  assert.equal(parseJobId('no job control\n\x1b[2mbackgrounded\x1b[0m · c72bb12c · name\n  claude attach c72bb12c'), 'c72bb12c')
  assert.equal(parseJobId('claude attach c72bb12c'), undefined)
  assert.equal(parseJobId('backgrounded · --rm-all'), undefined)
})

test('loginShell: bash and zsh only', () => {
  assert.equal(loginShell('/usr/bin/zsh'), '/usr/bin/zsh')
  for (const s of ['/usr/bin/fish', 'bash', null]) assert.equal(loginShell(s), '/bin/bash')
})

test('★ configDirVar: the default profile leaves the variable unset unless its inner file is the newer one', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nyan-home-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.claude'))
  assert.equal(await configDirVar(join(home, '.claude-r'), home), join(home, '.claude-r'))
  await writeFile(join(home, '.claude.json'), '{}')
  assert.equal(await configDirVar(join(home, '.claude'), home), undefined)
  await new Promise((r) => setTimeout(r, 20))
  await writeFile(join(home, '.claude', '.claude.json'), '{}')
  assert.equal(await configDirVar(join(home, '.claude'), home), join(home, '.claude'))
})

test('★★★ ownScope: what the person wrote arrives as written (systemd puts `${VAR}` in by itself)', async (t) => {
  assert.equal(systemdVersion('systemd 259 (259.9-0ubuntu0.1)\n+PAM'), 259)
  assert.equal(systemdVersion('?'), 0)
  if (!hasOwnScope()) return t.skip('no systemd scope here')
  const text = '${NYAN_NOT_SET}/exit $HOME ${HOME} $$ %h `id`'
  const r = await runClaude(ownScope(['/bin/echo', text]), { env: process.env, timeoutMs: 10_000 })
  assert.equal(r.output.trim(), text)
})

test('★★ runClaude: a login shell that hangs and ignores SIGTERM ends at the timeout (or nothing could be started again)', async () => {
  const t0 = Date.now()
  const r = await runClaude(['/bin/bash', '-c', "trap '' TERM; while :; do sleep 0.2; done"], { env: process.env, timeoutMs: 500 })
  assert.deepEqual([r.ok, r.timedOut], [false, true])
  assert.ok(Date.now() - t0 < 5000)
})

test('★ configDirVar: always absolute (it is used from another folder)', async () => {
  assert.equal(await configDirVar('rel/.claude-x', '/nowhere'), join(process.cwd(), 'rel/.claude-x'))
})
