import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { test } from 'node:test'
import { connectTo, handOverSignIn, listeningInodes, listensOn, openCallback, parseCallback } from './signIn.ts'

const url = (u: string) => parseCallback({ callback_url: u })

test('★★★ parseCallback: only the address of a waiting sign-in', () => {
  assert.deepEqual(url('http://localhost:5123/callback?code=a%20b&state=s&iss=https%3A%2F%2Fx'), {
    port: 5123,
    path: '/callback?code=a%20b&state=s&iss=https%3A%2F%2Fx',
  })
  assert.ok(url('http://127.0.0.1:5123/callback?code=a&state=s'))
  const bad = [
    'https://localhost:5123/callback?code=a&state=s',
    'http://example.com:5123/callback?code=a&state=s',
    'http://localhost.example.com:5123/callback?code=a&state=s',
    'http://[::1]:5123/callback?code=a&state=s',
    'http://localhost/callback?code=a&state=s',
    'http://localhost:5123/?code=a&state=s',
    'http://localhost:5123/callback/x?code=a&state=s',
    'http://localhost:5123/x/../admin?code=a&state=s',
    'http://u:p@localhost:5123/callback?code=a&state=s',
    'http://localhost:5123/callback?state=s',
    'http://localhost:5123/callback?code=&state=s',
    'http://localhost:5123/callback?code=a',
    'http://localhost:5123/callback?code=a&code=b&state=s',
    'http://localhost:5123/callback?code=a&state=s&state=t',
    'not a url',
    '',
  ]
  for (const u of bad) assert.equal(url(u), undefined, u)
  for (const i of [undefined, null, {}, { callback_url: 1 }, 'x']) assert.equal(parseCallback(i), undefined)
})

test('listeningInodes: only 127.0.0.1, only that port, only LISTEN', () => {
  const row = (local: string, st: string, inode: string) =>
    `   0: ${local} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0 100 0 0 10 0`
  const text = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    row('0100007F:1403', '0A', '11'),
    row('0100007F:1403', '01', '12'),
    row('00000000:1403', '0A', '13'),
    row('0100007F:1404', '0A', '14'),
    '',
  ].join('\n')
  assert.deepEqual(listeningInodes(text, 0x1403), ['11'])
  assert.deepEqual(listeningInodes(text, 80), [])
})

async function serve(status: number, seen: string[]): Promise<{ server: Server; port: number }> {
  const server = createServer((q, s) => {
    seen.push(`${q.method} ${q.headers.host} ${q.url}`)
    s.writeHead(status, status === 302 ? { location: '/elsewhere' } : {})
    s.end('x')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { server, port: (server.address() as AddressInfo).port }
}

test('★★ listensOn / openCallback against a real listener', async () => {
  const seen: string[] = []
  const { server, port } = await serve(200, seen)
  let connections = 0
  server.on('connection', () => connections++)
  try {
    assert.equal(await listensOn(process.pid, port), true)
    assert.equal(await listensOn(process.ppid, port), false, 'another process')
    assert.equal(await openCallback((await connectTo(port))!, { port, path: '/callback?code=a&state=s' }), 200)
    assert.deepEqual(seen, [`GET localhost:${port} /callback?code=a&state=s`])
    assert.equal(connections, 1, 'sent on the connection whose owner was checked')
  } finally {
    server.closeAllConnections()
    server.close()
  }
  assert.equal(await listensOn(process.pid, port), false, 'closed')
  assert.equal(await connectTo(port), undefined, 'nobody there')
})

test('openCallback: a redirect is not followed; no reply in time is undefined', async () => {
  const seen: string[] = []
  const { server, port } = await serve(302, seen)
  assert.equal(await openCallback((await connectTo(port))!, { port, path: '/callback' }), 302)
  assert.equal(seen.length, 1)
  server.closeAllConnections()
  server.close()
  const mute = createServer(() => undefined)
  await new Promise<void>((r) => mute.listen(0, '127.0.0.1', r))
  assert.equal(await openCallback((await connectTo((mute.address() as AddressInfo).port))!, { port: 1, path: '/callback' }, 60), undefined)
  mute.closeAllConnections()
  mute.close()
})

test('★★★ a connection that is already gone: it still ends (the card must stay answerable / codex review, blocker)', async () => {
  const { server, port } = await serve(200, [])
  try {
    const cb = { port, path: '/callback?code=a&state=s' }
    const gone = (await connectTo(port))!
    gone.destroy()
    await new Promise((r) => setTimeout(r, 20))
    const end = await Promise.race([openCallback(gone, cb, 50), new Promise((r) => setTimeout(() => r('hung'), 1000))])
    assert.equal(end, undefined)
    // …and closed while we look: nothing is sent
    let sent = 0
    const r = await handOverSignIn('s1', cb, async () => true, {
      proc: async () => ({ pid: process.pid }),
      connect: async () => gone,
      listens: async () => true,
      open: async () => (sent++, 200),
    })
    assert.equal(r, 'not-waiting')
    assert.equal(sent, 0)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('★★★ handOverSignIn: connect, then whose port, then still asked, then send on that connection', async () => {
  const cb = { port: 5, path: '/callback?code=a&state=s' }
  let steps: string[] = []
  const sock = { destroy: () => steps.push('closed') } as unknown as Socket
  const run = async (o: { proc?: boolean; there?: boolean; mine?: boolean; asked?: boolean; status?: number | undefined }) => {
    steps = []
    return handOverSignIn('s1', cb, async () => (steps.push('asked?'), o.asked ?? true), {
      proc: async (id) => (id === 's1' && (o.proc ?? true) ? { pid: 11 } : undefined),
      connect: async (port) => (steps.push(`connect ${port}`), (o.there ?? true) ? sock : undefined),
      listens: async (pid, port) => (steps.push(`whose ${pid}:${port}`), o.mine ?? true),
      open: async (s, c) => {
        assert.equal(s, sock)
        steps.push(`send ${c.path}`)
        return 'status' in o ? o.status : 200
      },
    })
  }
  assert.equal(await run({}), 'handed')
  // ⚠️ The order is the point: a port taken by another program between the check and the request must not get the code
  assert.deepEqual(steps, ['connect 5', 'whose 11:5', 'asked?', 'send /callback?code=a&state=s', 'closed'])
  for (const [o, want] of [
    [{ proc: false }, 'not-waiting'],
    [{ there: false }, 'not-waiting'],
    [{ mine: false }, 'not-waiting'],
    [{ asked: false }, 'gone'],
  ] as const) {
    assert.equal(await run(o), want)
    assert.ok(!steps.some((x) => x.startsWith('send')), want)
  }
  assert.equal(await run({ status: 400 }), 'refused')
  assert.equal(await run({ status: 302 }), 'refused')
  assert.equal(await run({ status: undefined }), 'unknown')
  assert.equal(steps.at(-1), 'closed')
})
