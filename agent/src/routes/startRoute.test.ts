// The endpoints for starting a session from the phone (`routes/start.ts`): what is refused before anything runs.
// ⚠️ `claude` here is a stand-in that writes down its arguments; no real one is started.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import type { Identity } from '../auth.ts'
import { folderId, startUnavailable } from '../claude/start.ts'
import { loadConfig } from '../config.ts'
import { HttpError, type Ctx } from '../router.ts'
import { health } from './health.ts'
import { buildRouter } from './index.ts'
import { endBackground, startOptions, startRoute } from './start.ts'

const SECRET = 'the plan nobody may read'

async function world(t: TestContext, start: unknown): Promise<{ base: string; folder: string; dir: string }> {
  const base = await mkdtemp(join(tmpdir(), 'nyan-startroute-'))
  const keep = ['NYAN_REMOTE_STATE_DIR', 'NYAN_REMOTE_CLAUDE_BIN'].map((k) => [k, process.env[k]] as const)
  process.env.NYAN_REMOTE_STATE_DIR = join(base, 'state')
  process.env.NYAN_REMOTE_CLAUDE_BIN = join(base, 'claude')
  await writeFile(join(base, 'claude'), `#!/bin/sh\necho ran >> '${base}/ran'\nexit 1\n`, { mode: 0o755 })
  const dir = join(base, '.claude-x')
  await mkdir(join(dir, 'projects'), { recursive: true })
  await mkdir(join(dir, 'sessions'))
  await mkdir(join(base, 'state'))
  await writeFile(join(base, 'state', 'config.json'), JSON.stringify({ allowedLogins: [], hookToken: 'x'.repeat(40), configDirs: [dir], start }))
  await writeFile(join(dir, '.claude.json'), JSON.stringify({ pad: 'x'.repeat(1100), projects: { [base]: { hasTrustDialogAccepted: true } } }))
  await loadConfig()
  t.after(async () => {
    for (const [k, v] of keep) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(base, { recursive: true, force: true })
  })
  return { base, folder: folderId(base), dir }
}

const post = (body: unknown): Ctx => {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { 'content-type': 'application/json' } })
  return { req, res: {}, params: {}, url: new URL('http://127.0.0.1/start'), identity: { via: 'device', deviceId: 'abcdefghijkl' } as unknown as Identity } as unknown as Ctx
}
const status = async (p: Promise<unknown>): Promise<number> => p.then(() => 200, (e: unknown) => (e instanceof HttpError ? e.status : 599))

test('★★★ off: neither the list nor starting, and no marker for the button', async (t) => {
  const w = await world(t, { enabled: false })
  assert.equal(await status(startOptions()), 403)
  assert.equal(await status(startRoute(post({ tool: 'claude', account: '.claude-x', folder: w.folder, text: 'hi' }))), 403)
  assert.equal(existsSync(join(w.base, 'ran')), false)
  assert.ok(!(await health()).features?.includes('start-session'))
})

test('★★★ starting is POST only', () => {
  const r = buildRouter()
  assert.ok(r.match('POST', '/start'))
  assert.ok(r.match('GET', '/start'), 'the list')
  assert.ok(!r.match('GET', '/sessions/x/dismiss'))
})

test('★★★ on: refused before anything runs (a command, nothing, too long, another tool, a path, another profile)', async (t) => {
  const w = await world(t, { enabled: true })
  const why = await startUnavailable()
  if (why) return t.skip(`cannot start here: ${why}`)
  assert.ok((await health()).features?.includes('start-session'))
  const ok = { tool: 'claude', account: '.claude-x', folder: w.folder, text: 'hi' }
  for (const over of [{ text: '/exit' }, { text: ' !ls' }, { text: '  ' }, { text: 7 }, { text: 'x'.repeat(70_000) }, { text: 'a\0b' }, { tool: 'gemini' }]) {
    assert.equal(await status(startRoute(post({ ...ok, ...over }))), 400, JSON.stringify(over).slice(0, 40))
  }
  for (const over of [{ tool: 'codex' }, { tool: 'agy' }, { folder: w.base }, { folder: undefined }, { account: '.claude' }, { account: w.dir }]) {
    assert.equal(await status(startRoute(post({ ...ok, ...over }))), 409, JSON.stringify(over).slice(0, 40))
  }
  assert.equal(existsSync(join(w.base, 'ran')), false, 'something was run')
})

test('★★★ the log says which device, never the text; two at once start one', async (t) => {
  const w = await world(t, { enabled: true })
  const why = await startUnavailable()
  if (why) return t.skip(`cannot start here: ${why}`)
  const lines: string[] = []
  t.mock.method(console, 'log', (s: string) => lines.push(s))
  const body = { tool: 'claude', account: '.claude-x', folder: w.folder, text: SECRET }
  const both = await Promise.all([status(startRoute(post(body))), status(startRoute(post(body)))])
  assert.deepEqual(both.sort(), [429, 502])
  assert.equal(await readFile(join(w.base, 'ran'), 'utf8'), 'ran\n')
  assert.ok(lines.some((l) => l.includes('by=device:abcdefgh')), lines.join('\n'))
  assert.ok(!lines.join('\n').includes(SECRET))
})

test('★★ endBackground: only a background session, by its own id', async (t) => {
  const w = await world(t, undefined)
  const { aliveProcStartFreshSync } = await import('../claude/sessionIndex.ts')
  const put = (kind: string) =>
    writeFile(join(w.dir, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'E', kind, jobId: '1a2b3c4d', status: 'idle', procStart: aliveProcStartFreshSync(process.pid) }))
  const stopped: string[] = []
  const stop = async (bg: { jobId: string }) => (stopped.push(bg.jobId), true)
  await put('interactive')
  assert.equal(await endBackground('E', stop), undefined)
  await put('bg')
  assert.equal(await endBackground('E', stop), true)
  assert.deepEqual(stopped, ['1a2b3c4d'])
  assert.equal(await status(endBackground('E', async () => false)), 502)
  // ★ Written with other spacing, as a Mac does on days 1-9 (`sameProcStart`)
  const file = join(w.dir, 'sessions', `${process.pid}.json`)
  const entry = JSON.parse(readFileSync(file, 'utf8'))
  await writeFile(file, JSON.stringify({ ...entry, procStart: ` ${entry.procStart} ` }))
  // ⚠️ Its index entry vanished between the two looks, but it still runs ⇒ stopped, not reported as ended
  const index = join(w.dir, 'sessions', `${process.pid}.json`)
  const { serializeBySession } = await import('../claude/keys.ts')
  const blocker = serializeBySession('E', async () => {
    await new Promise((r) => setTimeout(r, 200))
    await rm(index)
  })
  assert.equal(await endBackground('E', stop), true)
  await blocker
  assert.deepEqual(stopped, ['1a2b3c4d', '1a2b3c4d'])
})
