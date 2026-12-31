// Which Codex conversations the phone started (`started.ts`): kept over a restart, never over a broken file.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { StartedThreads } from './started.ts'

function state(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'nyan-started-'))
  const prev = process.env['NYAN_REMOTE_STATE_DIR']
  process.env['NYAN_REMOTE_STATE_DIR'] = dir
  t.after(() => {
    if (prev === undefined) delete process.env['NYAN_REMOTE_STATE_DIR']
    else process.env['NYAN_REMOTE_STATE_DIR'] = prev
    rmSync(dir, { recursive: true, force: true })
  })
  return join(dir, 'codex-started.json')
}

test('★★ kept over a restart, gone once closed (also when it closes before the file was read)', async (t) => {
  const file = state(t)
  const a = new StartedThreads()
  assert.equal(existsSync(file), false)
  await Promise.all([a.add('one'), a.add('two'), a.add('three')])
  const b = new StartedThreads()
  await b.dropWhere((id) => id === 'two')
  assert.deepEqual(['one', 'two', 'three'].map((x) => b.has(x)), [true, false, true])
  await b.dropWhere(() => false)
  const c = new StartedThreads()
  await c.load()
  assert.deepEqual(['one', 'two', 'three'].map((x) => c.has(x)), [true, false, true])
})

test('★★ a broken file is left as it is, and this run still knows its own', async (t) => {
  const file = state(t)
  t.mock.method(console, 'warn', () => undefined)
  for (const text of ['{', '{"v":2,"ids":["x"]}', '{"v":1,"ids":[1]}', '{"v":1}']) {
    writeFileSync(file, text)
    const a = new StartedThreads()
    await a.add('mine')
    assert.equal(a.has('mine'), true)
    assert.equal(a.has('x'), false)
    assert.equal(readFileSync(file, 'utf8'), text)
  }
})

test('★★ a list of the open conversations does not judge one just started, only later', async (t) => {
  state(t)
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const a = new StartedThreads()
  await a.add('new')
  await a.dropMissing(() => true)
  assert.equal(a.has('new'), true)
  t.mock.timers.tick(60_000)
  await a.dropMissing(() => true)
  assert.equal(a.has('new'), false)
})
