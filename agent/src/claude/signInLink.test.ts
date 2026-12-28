import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { finishSignInLink, listSignInLinks, lookAtQuestion, opensElsewhere, readablePane, readSignInLink, watchSignInLink, type Asked, type LinkDeps } from './signInLink.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const URL_ =
  'https://mcp.example.com/authorize?response_type=code&client_id=c1&code_challenge=4FK7uFUW6qnaWaFHB-BeMLTfqkgZrCzLroLSa3DTA90' +
  '&code_challenge_method=S256&redirect_uri=http%3A%2F%2Flocalhost%3A56030%2Fcallback&state=qhYMsYaAWT4pJ_6s4prRJygEqItGuInn3&resource=https%3A%2F%2Fmcp.example.com%2Fmcp'
const INTRO = '∷ Opening your browser to sign in to MCP server "rig". If it doesn\'t open, use this link to the server\'s sign-in page:'

/** As Claude Code 2.1.358 draws it: words wrapped at `width`, the link broken there (`inline`: it starts after the last words) */
function drawn(url = URL_, { width = 52, inline = false, intro = INTRO } = {}): string {
  const rows = ['']
  for (const word of intro.split(' ')) {
    const last = rows.at(-1)!
    const next = last ? `${last} ${word}` : word
    if (next.length <= width) rows[rows.length - 1] = next
    else rows.push(`  ${word}`)
  }
  let rest = url
  if (inline) {
    const room = Math.max(0, width - rows.at(-1)!.length - 1)
    rows[rows.length - 1] += ` ${rest.slice(0, room)}`
    rest = rest.slice(room)
  }
  for (; rest; rest = rest.slice(width - 2)) rows.push(`  ${rest.slice(0, width - 2)}`)
  return ['❯ do it', '', ...rows, '', '✻ Architecting… (3s)', '  ⎿  Tip: a tip', '────', '❯ '].join('\n')
}
/** (the rows are the terminal's width less 8) */
const read = (text: string, server = 'rig', width = 52) => readSignInLink({ cols: width + 8, text }, server)

test('★★★ readSignInLink: the whole link, however it is broken over rows', () => {
  for (const width of [52, 72, 90, 192, 400]) {
    assert.deepEqual(read(drawn(URL_, { width }), 'rig', width), { url: URL_, port: 56030, state: 'qhYMsYaAWT4pJ_6s4prRJygEqItGuInn3' }, `${width}`)
    if (width > 60) assert.equal(read(drawn(URL_, { width, inline: true }), 'rig', width)?.url, URL_, `inline ${width}`)
  }
})

test('★★★ readSignInLink: the rows as really drawn at 120 columns (the first row of the link is one short)', () => {
  const rows = [
    "∷ Opening your browser to sign in to MCP server \"rig\". If it doesn't open, use this link to the server's sign-in",
    '  page: http://127.0.0.1:7902/authorize?response_type=code&client_id=c1&code_challenge=i6_vDMfnKrmapCihdPSrBme0',
    '  Q8eBZgdT1SL9KuJ6Tds&code_challenge_method=S256&redirect_uri=http%3A%2F%2Flocalhost%3A58291%2Fcallback&state=Aw',
    '  JSmVPMe482IY2t5CFeYQc6Yy1CE1yMnkAfqIupfbE&resource=http%3A%2F%2F127.0.0.1%3A7902%2Fmcp',
    '',
  ]
  const url = rows.slice(1).map((r) => r.trim().replace('page: ', '')).join('')
  assert.deepEqual(read(rows.join('\n'), 'rig', 112), { url, port: 58291, state: 'AwJSmVPMe482IY2t5CFeYQc6Yy1CE1yMnkAfqIupfbE' })
  // ⚠️ a character lost at the end of any row is not accepted
  for (const i of [1, 2]) {
    const cut = rows.map((r, k) => (k === i ? r.slice(0, -1) : r)).join('\n')
    assert.equal(read(cut, 'rig', 112), undefined, `row ${i}`)
  }
})

test('★★★ readSignInLink: nothing rather than a wrong link', () => {
  const rows = drawn().split('\n')
  const edit = (f: (r: string[]) => void): string => {
    const c = [...rows]
    f(c)
    return c.join('\n')
  }
  assert.equal(read(rows.join('\n'), 'other'), undefined, 'another server')
  assert.equal(read('nothing here', 'rig'), undefined)
  // ⚠️ a part the relay did not keep: a gap in a row, a row cut short, a missing first row
  assert.equal(read(edit((r) => (r[8] = r[8]!.slice(0, 20) + '   ' + r[8]!.slice(23))), 'rig'), undefined, 'a gap')
  assert.equal(read(edit((r) => (r[8] = r[8]!.slice(0, 40))), 'rig'), undefined, 'a short row')
  const at = rows.findIndex((r) => r.startsWith('  https://'))
  assert.equal(read(edit((r) => (r[at] = `${r[at]}x`)), 'rig'), undefined, 'a row that is too long')
  assert.equal(read(edit((r) => r.splice(2, 1)), 'rig'), undefined, 'no first row')
  // ⚠️ the same start, other words; and something right under the link (it may go on there)
  assert.equal(read(drawn(URL_, { intro: INTRO.replace('sign-in page:', 'signin page::') }), 'rig'), undefined, 'other words')
  const end = rows.findLastIndex((r) => /^ {2}\S+$/.test(r))
  assert.equal(read(edit((r) => (r[end] = `${r[end]!.slice(0, 20)}  ${r[end]!.slice(22)}`)), 'rig'), undefined, 'a gap in the last row')
  assert.equal(read(edit((r) => (r[end + 1] = '✻ more')), 'rig'), undefined, 'something under it')
  for (const [from, to] of [
    ['https://', 'javascript://'],
    ['https://', 'https://me:pw@'],
    ['localhost%3A56030', 'evil.example%3A56030'],
    ['localhost%3A56030', 'localhost'],
    ['%2Fcallback', '%2Fadmin'],
    ['&resource=', '&redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcallback&resource='],
    ['code_challenge=4F', 'code_challenge=F'],
    ['&state=qhYMsYaAWT4pJ_6s4prRJygEqItGuInn3', ''],
  ] as const) {
    assert.ok(URL_.includes(from))
    assert.equal(read(drawn(URL_.replace(from, to)), 'rig'), undefined, `${from} → ${to}`)
  }
})

test('★★★ readSignInLink: rows missing at the end are noticed (codex review: a link cut inside its state was accepted)', () => {
  for (const width of [52, 72, 80, 120, 232]) {
    for (const inline of [false, true]) {
      const rows = drawn(URL_, { width, inline }).split('\n')
      const end = rows.findLastIndex((r) => /^ {2}\S+$/.test(r) && !r.includes('Tip'))
      for (let n = 1; n < 3; n++) {
        const cut = [...rows]
        for (let i = 0; i < n; i++) cut[end - i] = ''
        assert.equal(read(cut.join('\n'), 'rig', width), undefined, `${width} ${inline} −${n}`)
      }
    }
  }
})

test('★ the latest one counts when an older sign-in is still on the screen', () => {
  const old = drawn(URL_.replace('56030', '40000'))
  assert.equal(read(`${old}\n${drawn()}`, 'rig')?.port, 56030)
})

// ── whose screen ──
test('★★★ readablePane: only a relay that says it answers, of this very process', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nyan-signin-pane-'))
  const prev = process.env['NYAN_REMOTE_STATE_DIR']
  process.env['NYAN_REMOTE_STATE_DIR'] = dir
  t.after(async () => {
    if (prev === undefined) delete process.env['NYAN_REMOTE_STATE_DIR']
    else process.env['NYAN_REMOTE_STATE_DIR'] = prev
    await rm(dir, { recursive: true, force: true })
  })
  await mkdir(join(dir, 'panes'))
  const reg = (over: object) => writeFile(join(dir, 'panes', '7.json'), JSON.stringify({ v: 1, pid: 7, procStart: 'S', socket: '/s', tail: true, ...over }))
  const one = async () => ({ pid: 7, procStart: 'S' })
  await reg({})
  assert.deepEqual(await readablePane('s1', one), { pid: 7, procStart: 'S', socketPath: '/s' })
  assert.equal(await readablePane('s1', async () => undefined), undefined, 'none, or open in two windows')
  // ⚠️ an older relay would type the request into the CLI
  await reg({ tail: undefined })
  assert.equal(await readablePane('s1', one), undefined, 'an older relay')
  await reg({ tail: undefined, screen: true })
  assert.equal(await readablePane('s1', one), undefined, "agy's")
  await reg({ pid: 8 })
  assert.equal(await readablePane('s1', one), undefined, 'of another pid')
  await reg({ procStart: 'OLD' })
  assert.equal(await readablePane('s1', one), undefined, 'a registration left by another process')
})

// ── the watch ──
let listening = true
const scr = (text: string) => ({ cols: 60, text })
const ASKED: Asked = { pane: { pid: 7, procStart: 'S', socketPath: '/s' } }
/** Runs a watch to its end, and tells whether a link was shown at any moment */
async function everShown(asked: Asked, over: Partial<LinkDeps>): Promise<boolean> {
  let seen = false
  const look = setInterval(() => (seen ||= listSignInLinks().length > 0), 1)
  await watchSignInLink('s1', 'rig', asked, base({ findMs: 60, holdMs: 30, ...over }))
  clearInterval(look)
  return seen
}
const base = (over: Partial<LinkDeps> = {}): Partial<LinkDeps> => ({
  pane: async () => ({ pid: 7, procStart: 'S', socketPath: '/s' }),
  readScreen: async () => scr(drawn()),
  listens: async (pid, port) => pid === 7 && port === 56030 && listening,
  hand: async () => 'handed',
  findMs: 200,
  findEveryMs: 5,
  holdEveryMs: 5,
  holdMs: 5000,
  ...over,
})
afterEach(async () => {
  listening = false
  await sleep(40)
  listening = true
  assert.deepEqual(listSignInLinks(), [])
})
const back = (o: { port?: number; state?: string } = {}) =>
  `http://localhost:${o.port ?? 56030}/callback?code=abc&state=${o.state ?? 'qhYMsYaAWT4pJ_6s4prRJygEqItGuInn3'}`

test('★★★ shown once the port is the session\'s own, and gone when Claude Code stops waiting', async () => {
  let looks = 0
  const done = watchSignInLink('s1', 'rig', ASKED, base({ readScreen: async () => scr(++looks < 3 ? 'not yet' : drawn()) }))
  await sleep(60)
  const [l] = listSignInLinks()
  assert.deepEqual([l?.sessionId, l?.server, l?.url], ['s1', 'rig', URL_])
  listening = false
  await done
  assert.deepEqual(listSignInLinks(), [])
  assert.equal(await finishSignInLink(l!.key, back()), 'gone')
})

test('★★★ never shown, not even for a moment: another port, one look only, the earlier link, another process', async () => {
  assert.equal(await everShown(ASKED, {}), true, 'the check itself works')
  assert.equal(await everShown(ASKED, { listens: async () => false }), false, "the port is not the session's own")
  let n = 0
  assert.equal(await everShown(ASKED, { readScreen: async () => scr(drawn(n++ % 2 ? URL_ : URL_.replace('qhYM', 'aaaa'))) }), false, 'it changes')
  assert.ok(n > 3)
  assert.equal(await everShown({ ...ASKED, old: URL_ }, {}), false, 'the link was there before the question')
  // (round 2 of the review: the session resumed by another process while we looked)
  assert.equal(await everShown(ASKED, { pane: async () => ({ pid: 8, procStart: 'T', socketPath: '/t' }), listens: async () => true }), false, 'another process')
  assert.equal(await everShown(ASKED, { pane: async () => ({ pid: 7, procStart: 'T', socketPath: '/t' }) }), false, 'the pid used again')
  assert.equal(await everShown(ASKED, { pane: async () => undefined }), false)
  assert.equal(await everShown(ASKED, { readScreen: async () => scr(drawn(URL_.replace('mcp.example.com/a', '127.0.0.1:9000/a'))) }), false, 'a page only the PC can open')
  // it never throws: the answer that started it is long gone
  assert.equal(await everShown(ASKED, { readScreen: async () => Promise.reject(new Error('x')) }), false)
  // one failed look on the way is not the end
  let m = 0
  assert.equal(await everShown(ASKED, { pane: async () => (m++ === 0 ? undefined : ASKED.pane) }), true)
})

test('★★ lookAtQuestion: whose question it is, and the earlier link still on that screen', async () => {
  assert.deepEqual(await lookAtQuestion('s1', 'rig', base()), { ...ASKED, old: URL_ })
  assert.deepEqual(await lookAtQuestion('s1', 'rig', base({ readScreen: async () => scr('nothing') })), { ...ASKED, old: undefined })
  assert.equal(await lookAtQuestion('s1', 'rig', base({ readScreen: async () => undefined })), undefined)
  assert.equal(await lookAtQuestion('s1', 'rig', base({ pane: async () => undefined })), undefined)
  assert.equal(await lookAtQuestion('s1', 'rig', base({ pane: async () => Promise.reject(new Error('x')) })), undefined)
})

test('★★★ only this sign-in\'s own address is opened, and only once at a time', async () => {
  const handed: string[] = []
  let result: 'refused' | 'handed' = 'refused'
  let pid = 7
  void watchSignInLink('s1', 'rig', ASKED, base({
    pane: async () => ({ ...ASKED.pane, pid }),
    listens: async (p, port) => p === 7 && port === 56030 && listening,
    holdEveryMs: 60_000,
    hand: async (id, cb, stillAsked, deps) => {
      assert.equal(await stillAsked(), true)
      if (!(await deps!.proc!(id))) return 'not-waiting'
      handed.push(`${id} ${cb.port} ${cb.path}`)
      await sleep(10)
      return result
    },
  }))
  await sleep(30)
  const key = listSignInLinks()[0]!.key
  for (const bad of ['', 'https://mcp.example.com/', URL_, back({ port: 56031 }), back({ state: 'x' }), back().replace('localhost', 'evil.example')]) {
    assert.equal(await finishSignInLink(key, bad), 'other-address', bad)
  }
  assert.deepEqual(handed, [])
  const [a, b] = await Promise.all([finishSignInLink(key, ` ${back()}\n`), finishSignInLink(key, back())])
  assert.deepEqual([a, b], ['refused', 'busy'])
  assert.equal(listSignInLinks().length, 1, 'refused: it stays, to try again')
  // ⚠️ asked again at that moment, not only by the slow watch: another process has the session by now
  pid = 8
  assert.equal(await finishSignInLink(key, back()), 'not-waiting')
  pid = 7
  result = 'handed'
  assert.equal(await finishSignInLink(key, back()), 'handed')
  assert.deepEqual(listSignInLinks(), [])
  assert.deepEqual(handed, Array(2).fill('s1 56030 /callback?code=abc&state=qhYMsYaAWT4pJ_6s4prRJygEqItGuInn3'))
})

test('★★ a second sign-in of the same session replaces the first; one failed look does not take it away', async () => {
  let misses = 0
  void watchSignInLink('s1', 'rig', ASKED, base({ listens: async () => (listening ? ++misses % 2 === 1 : false) }))
  await sleep(40)
  const first = listSignInLinks()[0]!.key
  void watchSignInLink('s1', 'rig', ASKED, base())
  await sleep(40)
  assert.equal(listSignInLinks().length, 1)
  assert.notEqual(listSignInLinks()[0]!.key, first)
})

test('★★ gone when another process has the session, and after a while even if the port stays open', async () => {
  let start = 'S'
  const pane = async () => ({ pid: 7, procStart: start, socketPath: '/s' })
  void watchSignInLink('s1', 'rig', ASKED, base({ pane }))
  await sleep(40)
  assert.equal(listSignInLinks().length, 1)
  start = 'T'
  await sleep(40)
  assert.deepEqual(listSignInLinks(), [])
  await watchSignInLink('s1', 'rig', ASKED, base({ holdMs: 30 }))
  assert.deepEqual(listSignInLinks(), [])
})

test('★★ two servers of one session at the same time, on one screen: neither takes the other\'s card away', async () => {
  let bWaits = true
  const both = `${drawn()}\n${drawn(URL_.replace('56030', '56031'), { intro: INTRO.replace('"rig"', '"two"') })}`
  const over = { readScreen: async () => scr(both), listens: async (_: number, port: number) => (port === 56031 ? bWaits : port === 56030) && listening }
  void watchSignInLink('s1', 'rig', ASKED, base(over))
  void watchSignInLink('s1', 'two', ASKED, base(over))
  await sleep(40)
  assert.deepEqual(listSignInLinks().map((l) => l.server).sort(), ['rig', 'two'])
  bWaits = false
  await sleep(40)
  assert.deepEqual(listSignInLinks().map((l) => l.server), ['rig'])
  // ⚠️ never the earlier link of a server when its latest cannot be read
  const cut = drawn(URL_.replace('56030', '56032')).split('\n')
  cut[8] = cut[8]!.slice(0, 30)
  assert.equal(read(`${drawn()}\n${cut.join('\n')}`), undefined)
})

test('★★★ a search ends when the same server asks again (that question may be answered on the PC), and when a newer one started', async () => {
  for (const next of [() => lookAtQuestion('s1', 'rig', base()), () => watchSignInLink('s1', 'rig', ASKED, base({ findMs: 1 }))]) {
    let seen: { cols: number; text: string } | undefined
    const first = watchSignInLink('s1', 'rig', ASKED, base({ findMs: 2000, readScreen: async () => seen }))
    await sleep(20)
    await next()
    seen = scr(drawn())
    let shown = false
    const look = setInterval(() => (shown ||= listSignInLinks().length > 0), 1)
    await first
    clearInterval(look)
    assert.equal(shown, false)
  }
  // but a card already shown stays while another question of that server waits
  void watchSignInLink('s1', 'rig', ASKED, base())
  await sleep(40)
  await lookAtQuestion('s1', 'rig', base())
  await sleep(20)
  assert.equal(listSignInLinks().length, 1)
})

test('★ a sign-in page on this PC itself is not offered to a phone', () => {
  for (const h of ['localhost:1', 'a.localhost', 'localhost.', 'a.localhost.', '[::ffff:127.0.0.1]', '[::]', '127.0.0.1:7902', '127.1.2.3', '[::1]:5', '0.0.0.0']) assert.equal(opensElsewhere(`http://${h}/authorize`), false, h)
  for (const h of ['mcp.example.com', '192.168.0.5:80', 'localhost.example.com', '127.example.com', '[2001:db8::1]', 'notlocalhost']) assert.equal(opensElsewhere(`https://${h}/authorize`), true, h)
})
