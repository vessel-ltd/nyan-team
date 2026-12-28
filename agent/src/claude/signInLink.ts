// ★★ The sign-in link of an MCP server, on the phone too (2026-12-28 / ARCHITECTURE §9.9.1).
//
// ## Why the screen is read
//
// Asked "Sign in now?" (`isMcpSignIn`) and told "Sign in with browser", Claude Code opens the page in the browser **on the
// PC** and writes the link on the PC's screen, nowhere else (not in the transcript; the debug log blanks it):
//
//   ∷ Opening your browser to sign in to MCP server "rig". If it doesn't open, use this link to the server's sign-in
//     page: https://…/authorize?response_type=code&…&redirect_uri=http%3A%2F%2Flocalhost%3A58212%2Fcallback&state=…
//
// ⇒ After a person chose that **on the phone**, the relay is asked for Claude's latest output (`Tail` in scripts/relay.py)
//   until the link is there. The person signs in on the phone, ends on a page that cannot open (`localhost` is the phone
//   there), and pastes its address: this agent opens it on the PC (`handOverSignIn`), as the PC's browser would have.
//   ★ The PC is not touched: its browser opens as before, and finishing there works as before.
//
// ## What keeps it narrow
//
//   1. Only after that answer on the phone, only for that session, and only for a while (`FIND_MS`, `HOLD_MS`)
//   2. The text must be exactly the CLI's, with this server's name, and the link whole (`readSignInLink`), and the same
//      twice in a row; not one that was on the screen before the question. When unsure, nothing is shown (the PC has it)
//   3. The port the link comes back to must be one **this session's own Claude Code** listens on
//   4. Only the process that had the session when the question came; a session open in two windows is left alone
//   5. The pasted address must carry the same port and the same `state`, or it is not opened
//
// ⚠️ Never log the link or the pasted address.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SignInLink } from '../../../shared/types.ts'
import { askRelay } from '../agy/screen.ts'
import { config } from '../config.ts'
import { broadcast } from '../events.ts'
import { machineName } from '../machine.ts'
import { readJsonFile } from '../state.ts'
import { discoverConfigDirs } from './configDirs.ts'
import type { PaneRecord } from './keys.ts'
import { sameProcStart, soleClaudeProcess } from './sessionIndex.ts'
import { handOverSignIn, listensOn, parseCallback, type SignInResult } from './signIn.ts'

/** How long the link is looked for after the answer (the CLI asks the server a few things first) */
const FIND_MS = 30_000
const FIND_EVERY_MS = 800
/** How often a shown link is checked: finished or given up on the PC ⇒ it goes away here too */
const HOLD_EVERY_MS = 3000
/** ⚠️ A port still listened on does not prove this sign-in is still wanted ⇒ never shown longer than this */
const HOLD_MS = 15 * 60_000

export interface FoundLink {
  url: string
  port: number
  state: string
}

/**
 * What Claude's latest output draws. ⚠️ It starts in the middle: a blank may be a place nothing was drawn on.
 * ★ That cannot cut a link short unnoticed: the CLI draws only cells that change, and the link is in italics, over text
 *   that is not ⇒ all of it is drawn. (Over an earlier link at the same place, its start is the same too: a gap there)
 */
export interface ClaudeScreen {
  cols: number
  text: string
}

/** The CLI writes this text in rows of the terminal's width less this (measured at 60, 80, 120 and 200 columns) */
const MARGIN = 8

/**
 * The link on this screen, or undefined when it is not there **whole**.
 * ⚠️ The CLI breaks it over full rows, then leaves a row empty. A gap, a row cut short, or a last row that is full (more
 *    may follow) ⇒ undefined: a wrong link is worse than none.
 */
export function readSignInLink({ text, cols }: ClaudeScreen, server: string): FoundLink | undefined {
  const rows = text.split('\n').map((r) => r.trimEnd())
  const mine = `Opening your browser to sign in to MCP server "${server}". `
  const intro = `${mine}If it doesn't open, use this link to the server's sign-in page:`
  // ★ The latest one of this server (another server's may be under it). ⚠️ Never an earlier one instead of a broken one
  for (let start = rows.length - 1; start >= 0; start--) {
    if (!rows[start]!.startsWith('∷ Opening your browser')) continue
    let end = start + 1
    while (end < rows.length && /^ {2}\S/.test(rows[end]!)) end++
    const block = rows.slice(start, end)
    // the rows of the words, then the rows of the link (it may start on the last row of the words)
    let words = ''
    let at = 0
    while (at < block.length && words.length < intro.length) words += `${at ? ' ' : ''}${block[at++]!.slice(2)}`
    if (!words.startsWith(mine)) continue
    return rows[end] === '' && words.startsWith(intro) ? linkIn(block, at, words.slice(intro.length), cols) : undefined
  }
  return undefined
}

/** The link in the rows from `at` on (`first`: what stands after the words on the row before) */
function linkIn(block: string[], at: number, first: string, cols: number): FoundLink | undefined {
  if (first && !/^ \S+$/.test(first)) return undefined
  const parts = [...(first ? [first.slice(1)] : []), ...block.slice(at).map((r) => r.slice(2))]
  if (parts.length === 0 || parts.some((x) => /\s/.test(x))) return undefined
  // (Measured: a link that starts on the row of the last words may leave that row one short: 111 of 112 at 120 columns)
  const widths = block.slice(first ? at - 1 : at).map((r) => r.length)
  const full = cols - MARGIN
  if (widths.slice(0, -1).some((w, i) => w > full || w < (i === 0 && first ? full - 1 : full))) return undefined
  if (widths.at(-1)! >= full - (first && widths.length === 1 ? 1 : 0)) return undefined
  return checkLink(parts.join(''))
}

/** The parts of a sign-in link that comes back to this PC, or undefined for anything else */
function checkLink(url: string): FoundLink | undefined {
  let u: URL
  let back: URL
  try {
    u = new URL(url)
    const backs = u.searchParams.getAll('redirect_uri')
    if (backs.length !== 1) return undefined
    back = new URL(backs[0]!)
  } catch {
    return undefined
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return undefined
  if (back.protocol !== 'http:' || (back.hostname !== 'localhost' && back.hostname !== '127.0.0.1')) return undefined
  if (back.pathname !== '/callback' || !back.port) return undefined
  // ★ A lost character would show here (an S256 challenge is always 43 long)
  if (u.searchParams.get('code_challenge')?.length !== 43) return undefined
  const state = u.searchParams.getAll('state')
  if (state.length !== 1 || !state[0]) return undefined
  return { url, port: Number(back.port), state: state[0] }
}

export interface Pane {
  pid: number
  procStart: string
  socketPath: string
}

export interface LinkDeps {
  /** The session's own Claude process, and the relay socket it can be read through (undefined: it cannot) */
  pane: (sessionId: string) => Promise<Pane | undefined>
  readScreen: (socketPath: string) => Promise<ClaudeScreen | undefined>
  listens: (pid: number, port: number) => Promise<boolean>
  hand: typeof handOverSignIn
  findMs: number
  findEveryMs: number
  holdEveryMs: number
  holdMs: number
}

/** ⚠️ Not `findPane`: that one says no while the CLI shows a question, and here nothing is typed */
export async function readablePane(
  sessionId: string,
  live: (sessionId: string) => Promise<{ pid: number; procStart: string } | undefined> = async (id) =>
    soleClaudeProcess(await discoverConfigDirs(config().configDirs), id),
): Promise<Pane | undefined> {
  const proc = await live(sessionId)
  if (!proc) return undefined
  const rec = await readJsonFile<PaneRecord & { tail?: unknown }>(join('panes', `${proc.pid}.json`))
  if (rec.kind !== 'ok') return undefined
  const { pid, procStart, socket, tail } = rec.value
  // ⚠️ `tail`: an older relay would type the request into the CLI
  if (tail !== true || pid !== proc.pid || typeof procStart !== 'string' || !sameProcStart(procStart, proc.procStart)) return undefined
  return typeof socket === 'string' && socket ? { pid: proc.pid, procStart: proc.procStart, socketPath: socket } : undefined
}

const RELAY = fileURLToPath(new URL('../../../scripts/relay.py', import.meta.url))

/** The screen Claude's latest output draws (put together outside the relay: that one serves the PC's terminal) */
export async function readClaudeScreen(socketPath: string): Promise<ClaudeScreen | undefined> {
  const raw = await askRelay(socketPath)
  const eol = raw?.indexOf(10) ?? -1
  const head = raw && eol > 0 ? /^(\d+) (\d+) (\d+)$/.exec(raw.toString('latin1', 0, eol)) : null
  const body = raw?.subarray(eol + 1)
  // (short: the relay does not wait for us, what did not fit was dropped)
  if (!head || !body || body.length !== Number(head[3])) return undefined
  return new Promise((resolve) => {
    const out: Buffer[] = []
    const p = spawn('python3', [RELAY, '--screen', head[1]!, head[2]!], { stdio: ['pipe', 'pipe', 'ignore'], timeout: 3000 })
    p.on('error', () => resolve(undefined))
    p.stdin.on('error', () => undefined)
    p.stdout.on('data', (d: Buffer) => out.push(d))
    p.on('close', (code) => resolve(code === 0 ? { cols: Number(head[2]), text: Buffer.concat(out).toString('utf8') } : undefined))
    p.stdin.end(body)
  })
}

const DEPS: LinkDeps = {
  pane: readablePane,
  readScreen: readClaudeScreen,
  listens: listensOn,
  hand: handOverSignIn,
  findMs: FIND_MS,
  findEveryMs: FIND_EVERY_MS,
  holdEveryMs: HOLD_EVERY_MS,
  holdMs: HOLD_MS,
}

/** A sign-in page on this PC itself (an MCP server under development) cannot be opened on a phone: left to the PC */
export function opensElsewhere(url: string): boolean {
  const { hostname } = new URL(url)
  return !/^((.*\.)?localhost\.?|127\.[\d.]+|\[::1?\]|\[::ffff:7f[\da-f:]+\]|0\.0\.0\.0)$/.test(hostname)
}

/** What was seen when the question came: whose it is, and the link of an earlier sign-in still on that screen */
export interface Asked {
  pane: Pane
  old?: string
}

/** At the question: can its link be shown here too? (undefined: no). Its result goes to `watchSignInLink` after the answer */
export async function lookAtQuestion(sessionId: string, server: string, overrides: Partial<LinkDeps> = {}): Promise<Asked | undefined> {
  const deps = { ...DEPS, ...overrides }
  // ⚠️ A search that an earlier answer started must not find the link of this question (it may be answered on the PC)
  const whose = `${sessionId} ${server}`
  if (![...shown.values()].some((s) => s.info.sessionId === sessionId && s.info.server === server)) watches.delete(whose)
  try {
    const pane = await deps.pane(sessionId)
    const screen = pane && (await deps.readScreen(pane.socketPath))
    return pane && screen ? { pane, old: readSignInLink(screen, server)?.url } : undefined
  } catch {
    return undefined
  }
}

interface Shown {
  info: SignInLink
  link: FoundLink
  deps: LinkDeps
  pane: Pane
  handing?: boolean
}
const shown = new Map<string, Shown>()
/** The latest watch of each sign-in (session and server; an earlier one stops by itself) */
const watches = new Map<string, object>()

export function listSignInLinks(): SignInLink[] {
  return [...shown.values()].map((s) => s.info)
}

function changed(): void {
  broadcast({ type: 'permissions-changed', machine: machineName(), at: new Date().toISOString() })
}

function drop(key: string): void {
  if (shown.delete(key)) changed()
}

/** The pane, only while it is still the process that asked */
async function samePane(deps: LinkDeps, sessionId: string, p: Pane): Promise<Pane | undefined> {
  const now = await deps.pane(sessionId)
  return now && now.pid === p.pid && now.procStart === p.procStart ? now : undefined
}

/**
 * Look for the link, show it, and take it away once the CLI no longer waits for it.
 * ⚠️ Never throws, and nothing waits for it: without a link the PC goes on as before.
 */
export async function watchSignInLink(sessionId: string, server: string, asked: Asked, overrides: Partial<LinkDeps> = {}): Promise<void> {
  const deps = { ...DEPS, ...overrides }
  const me = {}
  const whose = `${sessionId} ${server}`
  watches.set(whose, me)
  for (const s of [...shown.values()]) if (s.info.sessionId === sessionId && s.info.server === server) drop(s.info.key)
  const wait = (ms: number): Promise<void> => new Promise((r) => void setTimeout(r, ms).unref())
  const current = (): boolean => watches.get(whose) === me
  let key: string | undefined
  try {
    const until = Date.now() + deps.findMs
    let last: string | undefined
    let link: FoundLink | undefined
    while (!link && current() && Date.now() < until) {
      const pane = await samePane(deps, sessionId, asked.pane)
      const screen = pane && (await deps.readScreen(pane.socketPath))
      const seen = screen && readSignInLink(screen, server)
      // ★ The same twice in a row: one look can fall in the middle of the drawing
      if (seen && seen.url !== asked.old && seen.url === last && (await deps.listens(asked.pane.pid, seen.port))) link = seen
      last = seen?.url
      if (!link) await wait(deps.findEveryMs)
    }
    if (!link || !current() || !opensElsewhere(link.url)) return
    key = randomUUID()
    shown.set(key, { info: { key, sessionId, server, url: link.url, at: new Date().toISOString() }, link, deps, pane: asked.pane })
    console.log(`[perm] sign-in link shown session=${sessionId.slice(0, 8)}`)
    changed()
    const end = Date.now() + deps.holdMs
    // (twice in a row: one failed look must not take the link away)
    for (let missed = 0; missed < 2 && current() && shown.has(key) && Date.now() < end; ) {
      await wait(deps.holdEveryMs)
      const there = (await samePane(deps, sessionId, asked.pane)) && (await deps.listens(asked.pane.pid, link.port))
      missed = there ? 0 : missed + 1
    }
  } catch (e) {
    console.warn(`[perm] sign-in link: ${e instanceof Error ? e.name : 'error'}`)
  } finally {
    if (key) drop(key)
    if (current()) watches.delete(whose)
  }
}

export type LinkAnswer = SignInResult | 'other-address' | 'busy'

/** The address the person ended on, pasted on the phone */
export async function finishSignInLink(key: string, pasted: string): Promise<LinkAnswer> {
  const s = shown.get(key)
  if (!s) return 'gone'
  const raw = pasted.trim()
  const cb = parseCallback({ callback_url: raw })
  if (!cb || cb.port !== s.link.port || new URL(raw).searchParams.get('state') !== s.link.state) return 'other-address'
  if (s.handing) return 'busy'
  s.handing = true
  try {
    const r = await s.deps.hand(s.info.sessionId, cb, async () => shown.has(key), {
      proc: (id) => samePane(s.deps, id, s.pane),
      listens: s.deps.listens,
    })
    if (r === 'handed') drop(key)
    return r
  } finally {
    s.handing = false
  }
}
