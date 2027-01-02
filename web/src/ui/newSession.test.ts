import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { StartAccount } from '../../../shared/types.ts'
import type { Transport } from '../transport/index.ts'
import { canLaunch, firstAccount, firstTool, launchAndWait, noFolderText, startHosts, startNote, startTextProblem, startTools } from './newSession.ts'

const tr = (id: string): Transport => ({ endpoint: { id } }) as unknown as Transport

test('★★ startHosts: only a reachable PC whose agent carries the marker (fail-closed)', () => {
  const st = (id: string, features?: readonly 'start-session'[], error?: string) => ({ endpoint: { id, label: id }, machine: `m-${id}`, features, error })
  const hosts = startHosts([st('a', ['start-session']), st('b', []), st('c'), st('d', ['start-session'], 'down'), st('e', ['start-session'])], [tr('a'), tr('b'), tr('c'), tr('d')])
  assert.deepEqual(hosts.map((h) => [h.endpointId, h.machine]), [['a', 'm-a']])
})

test('firstAccount: the profile used last', () => {
  const acc = (account: string, lastUsed?: string): StartAccount => ({ account, folders: [{ id: '1', name: 'x', path: '~/x', ...(lastUsed ? { lastUsed } : {}) }] })
  assert.equal(firstAccount([acc('.claude', '2026-12-01T00:00:00.000Z'), acc('.claude-r', '2026-12-02T00:00:00.000Z'), acc('.claude-s')])?.account, '.claude-r')
  assert.equal(firstAccount([]), undefined)
})

test('★ startTextProblem: empty, a command, too long', () => {
  assert.equal(startTextProblem('  \n', []), '')
  assert.equal(startTextProblem('hello', ['long-send']), undefined)
  for (const bad of ['/exit', ' !ls', 'x'.repeat(70_000)]) assert.ok(startTextProblem(bad, ['long-send']), bad.slice(0, 5))
})

test('★ NewSession: every choice of a PC asks again, also the PC already chosen (it stayed on "Loading…" / 2026-12-31)', () => {
  const src = readFileSync(new URL('./NewSession.tsx', import.meta.url), 'utf8')
  assert.match(src, /^ {2}const pickHost = \(id: string\): void => \{\n {4}setAsk\(\(n\) => n \+ 1\)$/m)
  assert.match(src, /^ {2}\}, \[hostId, ask\]\)$/m)
})

test('★★ the tools: one this app does not know is left out; the first with a folder is picked first', () => {
  const claude = { tool: 'claude' as const, accounts: [] }
  const codex = { tool: 'codex' as const, accounts: [{ account: '.codex', folders: [] }] }
  const tools = startTools({ tools: [claude, codex, { ...codex, tool: 'toString' as 'codex' }] })
  assert.deepEqual(tools, [claude, codex])
  assert.equal(firstTool(tools)?.tool, 'codex')
  assert.equal(firstTool([claude])?.tool, 'claude')
  assert.equal(firstTool([]), undefined)
})

test('★ nothing to pick: what the PC says comes first; each tool has its own words', () => {
  assert.equal(noFolderText({ tool: 'codex', accounts: [], note: 'open codex once' }), 'open codex once')
  assert.match(noFolderText({ tool: 'codex', accounts: [] }), /codex/)
  assert.match(noFolderText({ tool: 'claude', accounts: [] }), /claude/)
  assert.match(noFolderText({ tool: 'agy', accounts: [] }), /agy/)
  assert.doesNotMatch(startNote('codex'), /claude/)
  assert.match(startNote('agy'), /auto/)
  assert.match(startNote('claude'), /claude agents/)
})

test('★★ canLaunch: only a Codex that is not running, on a PC that can start it (an older agent answers 404)', () => {
  const stopped = { tool: 'codex' as const, accounts: [], note: 'not running' }
  assert.equal(canLaunch(stopped, ['start-session', 'codex-launch']), true)
  assert.equal(canLaunch(stopped, ['start-session']), false)
  assert.equal(canLaunch({ tool: 'codex', accounts: [] }, ['codex-launch']), false, 'running, without a trusted folder')
  assert.equal(canLaunch({ ...stopped, tool: 'claude' }, ['codex-launch']), false)
  assert.equal(canLaunch(undefined, ['codex-launch']), false)
})

test('★★★ launchAndWait: the start is asked once, then only read, until no home is coming up; the PC\'s reason is shown', async () => {
  const codex = (over: object) => ({ tools: [{ tool: 'codex' as const, accounts: [], ...over }] })
  const pc = (answers: ReturnType<typeof codex>[]) => {
    const calls: string[] = []
    const next = (name: string) => async () => (calls.push(name), answers.length > 1 ? answers.shift()! : answers[0]!)
    return { calls, pc: { launchCodex: next('launch'), startOptions: next('read') } }
  }
  const none = async () => undefined
  const coming = codex({ note: 'not running', starting: true })
  // The second home follows the first: its folders are waited for too
  const two = pc([coming, coming, codex({ starting: true }), codex({})])
  assert.deepEqual(await launchAndWait(two.pc, () => 0, none), codex({}).tools)
  assert.deepEqual(two.calls, ['launch', 'read', 'read', 'read'])
  // The phone was offline for one read
  const blip = pc([coming, codex({})])
  let reads = 0
  const flaky = { ...blip.pc, startOptions: async () => (reads++ === 0 ? Promise.reject(new Error('offline')) : blip.pc.startOptions()) }
  assert.deepEqual(await launchAndWait(flaky, () => 0, none), codex({}).tools)
  await assert.rejects(launchAndWait(pc([coming, codex({ note: 'codex was not found' })]).pc, () => 0, none), /codex was not found/)
  let clock = 0
  const slow = async () => void (clock += 5_000)
  await assert.rejects(launchAndWait(pc([coming]).pc, () => clock, slow), (e: Error) => !/not running/.test(e.message))
  assert.equal(clock, 60_000)
  // Gave up on one home: what is up can be used
  clock = 0
  assert.equal((await launchAndWait(pc([coming, codex({ starting: true })]).pc, () => clock, slow)).length, 1)
})

test('★★ NewSession: another tool or PC never keeps the folder picked before', () => {
  const src = readFileSync(new URL('./NewSession.tsx', import.meta.url), 'utf8')
  assert.match(src, /^ {4}setTool\(c\?\.tool\)\n {4}pick\(firstAccount\(c\?\.accounts \?\? \[\]\)\)$/m)
  assert.match(src, /^ {4}setTools\(undefined\)\n {4}pickTool\(undefined\)$/m)
})
