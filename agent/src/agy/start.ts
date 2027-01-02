// Start a new agy from the phone (2027-01-02 / docs/AGY.md §22). The rules are those of `claude/start.ts`.
//
// agy has no background mode, so it runs in a terminal nobody sees (`scripts/bg_view.py --start`), behind the same relay as
// one opened on the PC: from then on it is an ordinary agy row, and sending, cards, stop and notices work as they do there.
//
// ⚠️ What differs from Claude and Codex:
//   1. ⚠️⚠️ **Only the folders agy itself lists as trusted** (`trustedWorkspaces`), exactly: a folder below a trusted one still
//      gets the trust screen (measured 1.6.7), and nobody is there to answer it. Trust is never given here.
//   2. **The mode is always `auto`** (user decision 2027-01-02: what agy starts with by itself, and the same as Claude from the
//      phone). ⚠️ agy's auto lets more through than Claude's: `rm -rf` outside the folder ran without a card (measured 1.6.7).
//   3. ⚠️ What was written is an argument of a program that stays: on the PC it can be seen in the process list while that agy
//      runs (one person per PC / SECURITY.md).
//   4. One that does not get as far as a conversation is closed again: a sign-in or trust screen nobody can see must not stay.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { StartAccount } from '../../../shared/types.ts'
import { claudeEnv, executable, isShim, onPath, outlivesUs, ownScope, VIEW } from '../claude/background.ts'
import { listedFolder, loginShell, MAX_FOLDERS, type Folder, type StartFailure } from '../claude/start.ts'
import { startSetting } from '../config.ts'
import { readJsonFile, stateDir } from '../state.ts'
import { defaultAgyKeysDeps, findAgyTarget } from './keys.ts'
import { AGY_ACCOUNT, AGY_PREFIX, agyDir, agyHome, readAgyPidFile, transcriptPathOf, withLocksProbed } from './sessions.ts'

const MAX_SETTINGS = 1024 * 1024
/** ⚠️ With what comes around it, under the phone's `START_WAIT_MS`. Measured: 2.3–2.7 s */
const START_TIMEOUT_MS = 20_000

/** The real `agy` */
export function realAgy(home = homedir()): string | undefined {
  const set = process.env.NYAN_REMOTE_AGY_BIN
  if (set) return isAbsolute(set) && executable(set) && !isShim(set) ? set : undefined
  // ★ A service's PATH may lack the place agy's own installer uses
  return onPath('agy', [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'])
}

/** What is read from agy's `settings.json`: the trusted folders, and whether our status line relay is in place */
export function readAgySettings(raw: unknown): { folders: string[]; relayed: boolean } {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { trustedWorkspaces?: unknown; statusLine?: unknown }) : {}
  const sl = o.statusLine && typeof o.statusLine === 'object' ? (o.statusLine as { command?: unknown; enabled?: unknown }) : {}
  return {
    folders: Array.isArray(o.trustedWorkspaces) ? [...new Set(o.trustedWorkspaces.filter((p): p is string => typeof p === 'string' && isAbsolute(p)))] : [],
    relayed: typeof sl.command === 'string' && sl.command.includes('agy-statusline.sh') && sl.enabled !== false,
  }
}

async function settings(): Promise<ReturnType<typeof readAgySettings>> {
  const file = join(agyHome(), 'settings.json')
  try {
    if ((await stat(file)).size <= MAX_SETTINGS) return readAgySettings(JSON.parse(await readFile(file, 'utf8')))
  } catch {
    // none, or not readable: nothing can be started
  }
  return readAgySettings(undefined)
}

/**
 * Whether an agy can be started here.
 * ⚠️ Not without our status line relay (`nyan update` puts it there): the row would never show, and nobody could reach it
 */
export async function agyStartable(): Promise<boolean> {
  return outlivesUs() && realAgy() !== undefined && (await settings()).relayed
}

/** ★ When each folder was last used. ⚠️ agy's `history.jsonl` also holds what was typed: only these two fields are taken */
export function lastUsedIn(history: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const line of history.split('\n')) {
    try {
      const { workspace, timestamp } = JSON.parse(line) as { workspace?: unknown; timestamp?: unknown }
      if (typeof workspace !== 'string' || typeof timestamp !== 'number') continue
      const at = new Date(timestamp).toISOString()
      if ((out.get(workspace) ?? '') < at) out.set(workspace, at)
    } catch {
      // the cut first line, or one being written
    }
  }
  return out
}

async function historyTail(bytes = 512 * 1024): Promise<string> {
  const file = await open(join(agyHome(), 'history.jsonl')).catch(() => undefined)
  if (!file) return ''
  try {
    const { size } = await file.stat()
    const buf = Buffer.alloc(Math.min(bytes, size))
    const { bytesRead } = await file.read(buf, 0, buf.length, size - buf.length)
    return buf.toString('utf8', 0, bytesRead)
  } catch {
    return ''
  } finally {
    await file.close()
  }
}

async function agyFolders(): Promise<Folder[]> {
  const [{ folders }, history] = await Promise.all([settings(), historyTail()])
  const used = lastUsedIn(history)
  const found = await Promise.all(folders.map((path) => listedFolder(path, used.get(path))))
  return found
    .filter((f): f is Folder => f !== undefined)
    .sort((a, b) => (b.lastUsed ?? '').localeCompare(a.lastUsed ?? '') || a.path.localeCompare(b.path))
    .slice(0, MAX_FOLDERS)
}

/** ★ What can be picked. `undefined`: no agy can be started on this PC */
export async function agyStartAccounts(): Promise<StartAccount[] | undefined> {
  if (!(await agyStartable())) return undefined
  const folders = await agyFolders()
  return folders.length > 0 ? [{ account: AGY_ACCOUNT, folders: folders.map(({ dir: _dir, ...f }) => f) }] : []
}

/** Runs in the person's login shell: `$1` folder, then the command. ⚠️ After their rc files, which may `cd` */
const LAUNCH = 'cd -- "$1" || exit 97; shift; exec "$@"'

/** ★ The arguments of `agy`. `-i` takes the next word as it is, also one starting with `-` (only a lone flag, `-p`, is refused / 1.6.7) */
export function agyArgs(text: string): string[] {
  return [
    '--mode',
    'auto',
    // ★ For this session only, never saved (agy's help): the survey would cover the box of a screen nobody sees
    '--settings',
    '{"showFeedbackSurvey":false}',
    '-i',
    text,
  ]
}

export type AgyStartOutcome = { ok: true; sessionId: string } | { ok: false; reason: StartFailure }

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** The pid of the agy behind this start, once its relay has announced it */
async function pidOf(id: string): Promise<number | undefined> {
  for (const name of await readdir(join(stateDir(), 'panes')).catch(() => [])) {
    if (!/^\d+\.json$/.test(name)) continue
    const rec = await readJsonFile<{ pid?: unknown; start?: unknown }>(join('panes', name))
    if (rec.kind === 'ok' && rec.value?.start === id && typeof rec.value.pid === 'number') return rec.value.pid
  }
  return undefined
}

/** ⚠️ `text` was checked by the route (not empty, not a command, not too long) */
export async function agyStart(account: string, folder: string, text: string, timeoutMs = START_TIMEOUT_MS): Promise<AgyStartOutcome> {
  // ⚠️⚠️ The list is built again here: a folder no longer trusted (or gone) since the phone read it is refused
  const picked = account === AGY_ACCOUNT ? (await agyFolders()).find((f) => f.id === folder) : undefined
  if (!picked) return { ok: false, reason: 'no-folder' }
  // ⚠️ Here too: inside our own cgroup the next update of nyan would end it
  const agy = (await agyStartable()) ? realAgy() : undefined
  if (!agy) return { ok: false, reason: 'failed' }
  // ⚠️ Again right before it runs: turned off while this request was waiting
  if (!(await startSetting()).enabled) return { ok: false, reason: 'off' }

  const id = randomBytes(12).toString('hex')
  const [cmd, ...args] = ownScope([loginShell(), '-lic', LAUNCH, 'nyan-team', picked.dir, 'python3', VIEW, '--start', id, '--', agy, ...agyArgs(text)], 'nyan-team: agy')
  // ★ Its relay and its status line write to the state directory: say which one
  const env = { ...claudeEnv(undefined), NYAN_REMOTE_STATE_DIR: stateDir() }
  // ⚠️ `detached`: a process group of its own (on a Mac an update of nyan ends ours), and one to end when it does not work
  const child = spawn(cmd!, args, { env, cwd: homedir(), detached: true, stdio: 'ignore' })
  child.unref()
  let ended: number | string | undefined
  child.once('exit', (code, signal) => (ended = code ?? signal ?? 'gone'))
  child.once('error', () => (ended = 'error'))

  const until = Date.now() + timeoutMs
  let pid: number | undefined
  while (ended === undefined && Date.now() < until) {
    pid ??= await pidOf(id)
    const conv = pid === undefined ? undefined : readAgyPidFile(agyDir(), pid)?.state.conversationId
    if (conv !== undefined && (await stat(transcriptPathOf(conv)).then((s) => s.size > 0, () => false))) {
      // ★ Started = it can be reached, by the same look a send makes. ⚠️ So not what an earlier agy with the same pid left,
      //   nor one nobody could send to or end (codex / agy review)
      const target = await findAgyTarget(conv, await withLocksProbed(defaultAgyKeysDeps()))
      // ⚠️ Looked at again: that look can take seconds on a Mac (codex review)
      if (typeof target !== 'string' && target.pid === pid && ended === undefined && Date.now() < until) return { ok: true, sessionId: AGY_PREFIX + conv }
    }
    await wait(100)
  }
  // ⚠️ Never what it printed or was given (§6.2)
  console.log(`[start] agy did not start: ${ended === undefined ? `no conversation in time${pid === undefined ? ' (no relay)' : ''}` : `exit=${ended}`}`)
  if (ended === undefined && child.pid !== undefined) {
    // ⚠️ SIGKILL: an interactive bash stuck in its rc files ignores SIGTERM. Its terminal closes with it, and agy ends
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      // gone in between
    }
  }
  return { ok: false, reason: ended === 97 ? 'no-folder' : 'failed' }
}
