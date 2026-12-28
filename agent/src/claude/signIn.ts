// ★★ Finishing an MCP sign-in from the phone (2026-12-28 / ARCHITECTURE §9.9.1).
//
// ## Why not simply "allow"
//
// `mcp__<server>__complete_authentication` asks for a person at the PC: the CLI drops a hook's `allow` (`needsPcOf`).
// But the URL in it is only the address the browser would have opened: `http://localhost:<port>/callback?code=…&state=…`,
// where **the same Claude Code listens** since `authenticate`. Opened on the PC, the sign-in goes through without the
// tool (measured on 2.1.358). The phone's browser cannot do that (its `localhost` is the phone) ⇒ the agent does, once
// the person has read the PC's own warning on the card and pressed the button. The waiting call is then denied with a
// note, which closes the prompt on the PC (a `deny` does work).
//
// ## What keeps it narrow (⚠️ the URL was written by the model)
//
//   1. Only a person's press starts it (`permissionAnswer`): never auto-approve, never a team's leader
//   2. Only the exact shape of that address (`parseCallback`)
//   3. Only a port **this session's own Claude Code** listens on (`listensOn`), checked on the open connection
//   4. The CLI itself refuses a `state` it did not make (measured: 400, and it keeps waiting)
//
// ⚠️ 200 means "received", not "signed in": the CLI answers it before it trades the code (measured: 200 even when the
//    server then refuses). ⇒ Never say "signed in" anywhere.
// ⚠️ Never log the URL (it carries the code).

import { execFile } from 'node:child_process'
import { readdir, readFile, readlink } from 'node:fs/promises'
import { request } from 'node:http'
import { connect, type Socket } from 'node:net'

export interface Callback {
  port: number
  /** `/callback?…` */
  path: string
}

/** The address of a waiting sign-in, or undefined for anything else */
export function parseCallback(toolInput: unknown): Callback | undefined {
  const raw = (toolInput as { callback_url?: unknown } | null | undefined)?.callback_url
  if (typeof raw !== 'string' || raw.length > 8192) return undefined
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return undefined
  }
  if (u.protocol !== 'http:' || (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1')) return undefined
  if (u.username || u.password || u.pathname !== '/callback' || !u.port) return undefined
  for (const name of ['code', 'state']) {
    const v = u.searchParams.getAll(name)
    if (v.length !== 1 || !v[0]) return undefined
  }
  return { port: Number(u.port), path: u.pathname + u.search }
}

/** The inodes of the sockets listening on 127.0.0.1:`port` (`/proc/net/tcp`) */
export function listeningInodes(procNetTcp: string, port: number): string[] {
  const local = `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`
  return procNetTcp.split('\n').flatMap((line) => {
    const f = line.trim().split(/\s+/)
    return f[1] === local && f[3] === '0A' && f[9] ? [f[9]] : []
  })
}

/** Whether the process listens on 127.0.0.1:`port`. ⚠️ Cannot tell ⇒ false (nothing is opened) */
export async function listensOn(pid: number, port: number): Promise<boolean> {
  if (process.platform !== 'linux') {
    return new Promise((resolve) => {
      execFile(
        'lsof',
        ['-nP', '-a', '-p', String(pid), `-iTCP:${port}`, '-sTCP:LISTEN', '-Fn'],
        { timeout: 3000, env: { ...process.env, PATH: `${process.env['PATH'] ?? ''}:/usr/sbin:/usr/bin` } },
        (err, out) => resolve(!err && String(out).split('\n').includes(`n127.0.0.1:${port}`)),
      )
    })
  }
  try {
    const wanted = new Set(listeningInodes(await readFile('/proc/net/tcp', 'utf8'), port).map((i) => `socket:[${i}]`))
    if (wanted.size === 0) return false
    for (const fd of await readdir(`/proc/${pid}/fd`)) {
      if (wanted.has(await readlink(`/proc/${pid}/fd/${fd}`).catch(() => ''))) return true
    }
  } catch {
    // gone meanwhile / not ours to read
  }
  return false
}

/** A connection to 127.0.0.1:`port` (nothing sent yet), or undefined when nobody is there */
export function connectTo(port: number, timeoutMs = 2000): Promise<Socket | undefined> {
  return new Promise((resolve) => {
    const sock = connect({ host: '127.0.0.1', port })
    const give = (s: Socket | undefined): void => {
      clearTimeout(timer)
      if (!s) sock.destroy()
      resolve(s)
    }
    const timer = setTimeout(() => give(undefined), timeoutMs)
    // (stays attached: an error after the connection must not go unhandled)
    sock.on('error', () => give(undefined))
    sock.on('connect', () => give(sock))
  })
}

/** Ask for the address on that connection, as the browser on the PC would. The status, or undefined when no answer came */
export function openCallback(sock: Socket, cb: Callback, timeoutMs = 4000): Promise<number | undefined> {
  return new Promise((resolve) => {
    const req = request(
      // (a redirect is not followed: `http.request` never does)
      { createConnection: () => sock, path: cb.path, method: 'GET', headers: { host: `localhost:${cb.port}`, connection: 'close' } },
      (res) => {
        res.resume()
        resolve(res.statusCode)
      },
    )
    // ⚠️⚠️ Resolved here, not by the events: on a connection that is already gone neither 'error' nor 'close' comes, and the
    //    card would stay "on its way" for good, unanswerable (codex review, blocker)
    const timer = setTimeout(() => {
      resolve(undefined)
      req.destroy()
    }, timeoutMs)
    req.on('error', () => resolve(undefined))
    req.on('close', () => {
      clearTimeout(timer)
      resolve(undefined) // (nothing when it already answered)
    })
    req.end()
  })
}

/** `not-waiting`: we could not see this session's Claude Code listen there / `refused`: it said no / `unknown`: no answer came */
export type SignInResult = 'handed' | 'not-waiting' | 'gone' | 'refused' | 'unknown'

export interface SignInDeps {
  /** The session's own Claude process (`liveClaudeProcess`: identity checked) */
  proc: (sessionId: string) => Promise<{ pid: number } | undefined>
  listens?: (pid: number, port: number) => Promise<boolean>
  connect?: (port: number) => Promise<Socket | undefined>
  open?: (sock: Socket, cb: Callback) => Promise<number | undefined>
}

/**
 * Hand the address to the Claude Code that waits for it.
 * ⚠️ The order matters: connect, **then** ask whose port it is, and send on that same connection. The other way round,
 *    another program could take the port between the check and the request, and get the code (codex review).
 *    ★ Left as they are (one person per PC / SECURITY.md): a bare connection, with nothing sent, can reach another
 *      program's port; and a program that takes the connection and hands the port to Claude Code within that moment.
 * @param stillAsked asked right before anything is sent (the PC may have answered while we looked)
 */
export async function handOverSignIn(
  sessionId: string,
  cb: Callback,
  stillAsked: () => Promise<boolean>,
  deps: SignInDeps,
): Promise<SignInResult> {
  const proc = await deps.proc(sessionId)
  const sock = proc && (await (deps.connect ?? connectTo)(cb.port))
  if (!sock) return 'not-waiting'
  try {
    if (!(await (deps.listens ?? listensOn)(proc.pid, cb.port))) return 'not-waiting'
    if (!(await stillAsked())) return 'gone'
    if (sock.destroyed) return 'not-waiting' // (closed while we looked: nothing was sent)
    const status = await (deps.open ?? openCallback)(sock, cb)
    if (status === undefined) return 'unknown'
    return status === 200 ? 'handed' : 'refused'
  } finally {
    sock.destroy()
  }
}
