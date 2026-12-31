// `nyan new-session on|off` (2026-12-31).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setLang } from '../shared/i18n.ts'
import { report, statusText } from './new-session.mjs'
import { ROOT } from './nyan.mjs'

test('★★★ report: "off" is a success only when the running agent refuses too', () => {
  setLang('en')
  assert.equal(report({ enabled: false, running: false }).code, 0)
  assert.equal(report({ enabled: false, running: undefined }).code, 1, 'no answer is not "off"')
  const still = report({ enabled: false, running: true })
  assert.equal(still.code, 1)
  assert.match(still.text, /still accepts/)
  assert.equal(report({ enabled: true, running: true }).code, 0)
  assert.match(report({ enabled: true, why: 'platform', running: false, mac: true }).text, /Mac/)
  assert.match(report({ enabled: true, why: 'platform', running: false }).text, /systemd 254/)
  assert.match(report({ enabled: true, running: undefined }).text, /does not answer/)
  assert.match(report({ enabled: true, running: false }).text, /nyan update/)
  // ⚠️ "No claude" as this shell sees it is not the agent's view
  assert.equal(report({ enabled: true, why: 'no-claude', running: true }).code, 0)
  assert.match(report({ enabled: true, why: 'no-claude', running: false }).text, /cannot find claude/)
})

test('★★ the line of nyan status: the running agent’s answer first, and never "off" for a file that cannot be read', () => {
  setLang('en')
  const s = (o) => statusText({ config: 'ok', enabled: true, ...o })
  assert.match(s({ running: true, why: 'no-claude' }), /can be started/)
  assert.match(s({ running: false }), /does not accept/)
  assert.match(s({ running: undefined }), /not known/)
  assert.match(s({ running: false, why: 'platform', mac: true }), /Mac/)
  assert.match(s({ running: false, enabled: false }), /off in the settings/)
  assert.match(s({ running: undefined, enabled: false, config: 'unusable' }), /cannot be used/)
  assert.match(s({ running: undefined, enabled: false, config: 'missing' }), /not been started/)
})

test('★★ the notice after an update: only when the running agent offers it, and never a failure', async (t) => {
  let offered = true
  const w = await world(t, () => (offered ? ['start-session'] : []))
  const on = await w.nyan('--notice')
  assert.deepEqual([on.code, /can be started/.test(on.out)], [0, true], on.out)
  offered = false
  assert.deepEqual(await w.nyan('--notice'), { code: 0, out: '' })
})

/** The command for real, against a pretend agent. ⚠️ Its own HOME and state directory: this PC's service and settings are not looked at */
async function world(t, features) {
  const base = mkdtempSync(join(tmpdir(), 'nyan-ns-'))
  const server = createServer((_q, res) => res.end(JSON.stringify({ agentVersion: '1', features: features() })))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => {
    server.close()
    rmSync(base, { recursive: true, force: true })
  })
  mkdirSync(join(base, 'state'))
  const file = join(base, 'state', 'config.json')
  writeFileSync(file, JSON.stringify({ allowedLogins: [], hookToken: 'x', keep: 1 }))
  writeFileSync(join(base, 'state', 'hook-token'), 'x\n')
  const nyan = (...args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [join(ROOT, 'scripts', 'nyan.mjs'), 'new-session', ...args], {
        env: { PATH: '/usr/bin:/bin', HOME: base, NYAN_REMOTE_STATE_DIR: join(base, 'state'), NYAN_REMOTE_PORT: String(server.address().port), NYAN_LANG: 'en' },
      })
      let out = ''
      p.stdout.on('data', (d) => (out += d))
      p.stderr.on('data', (d) => (out += d))
      p.on('close', (code) => resolve({ code, out }))
    })
  return { file, nyan, read: () => JSON.parse(readFileSync(file, 'utf8')) }
}

test('★★★ off, then on: the file changes, the rest of it stays, and the answer is the running agent’s', async (t) => {
  let offered = true
  const w = await world(t, () => (offered ? ['start-session'] : []))
  let r = await w.nyan('off')
  assert.equal(r.code, 1, 'an agent that still offers it is not "off"')
  assert.deepEqual([w.read().start, w.read().keep], [{ enabled: false }, 1])
  offered = false
  r = await w.nyan('off')
  assert.deepEqual([r.code, /: off/.test(r.out)], [0, true], r.out)
  offered = true
  r = await w.nyan('on')
  assert.deepEqual([r.code, w.read().start], [0, { enabled: true }], r.out)
})

test('★★ only looking writes nothing; a wrong word or a broken file changes nothing', async (t) => {
  const w = await world(t, () => ['start-session'])
  const before = readFileSync(w.file, 'utf8')
  assert.equal((await w.nyan()).code, 0)
  for (const args of [['of'], ['on', 'off'], ['true']]) assert.equal((await w.nyan(...args)).code, 2)
  assert.equal(readFileSync(w.file, 'utf8'), before)
  writeFileSync(w.file, '{ broken')
  assert.equal((await w.nyan('off')).code, 1)
  assert.equal(readFileSync(w.file, 'utf8'), '{ broken')
})
