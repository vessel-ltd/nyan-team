// Background Claude Code sessions (`claude --bg` / 2026-12-30 / docs/ARCHITECTURE.md §9.14).
//
// They have no terminal on the PC. Claude Code itself keeps them running (its own supervisor), so the agent holds no
// worker and owns nothing (CLAUDE.md §1.5): what is here only finds the CLI, opens a terminal nobody sees for keystrokes
// (`scripts/bg_view.py`), and asks the CLI to end one.
//
// ⚠️⚠️ Everything that may start Claude Code's supervisor runs in a systemd scope of its own (`ownScope`). Started plainly
//    from this service it lands in the service's cgroup, and **stopping or updating nyan-team killed the session with it**
//    (measured 2026-12-28; in its own scope it stayed).

import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { accessSync, closeSync, constants, existsSync, openSync, readSync, statSync } from 'node:fs'
import { stat, unlink } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve as absolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJsonFile, stateDir, statePath } from '../state.ts'
import { sameProcStart } from './sessionIndex.ts'

export const VIEW = fileURLToPath(new URL('../../../scripts/bg_view.py', import.meta.url))

/** A live background session: what is needed to reach it */
export interface BackgroundRef {
  /** `jobId` in the index (the id `claude attach` / `claude stop` take) */
  jobId: string
  pid: number
  /** ⚠️ With the pid, who it is (a pid is used again) */
  procStart: string
  /** The profile's directory (its supervisor is per profile) */
  configDir: string
}

/** ⚠️ Handed to the CLI as an argument: only the form the CLI writes (never something starting with `-`) */
export const JOB_ID = /^[0-9a-f]{8}$/

export function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Line 2 of the file our installer puts on the PATH for `claude` and `agy` (`SHIM_MARK` in `install-relay.mjs`) */
const SHIM_LINE = '# nyan-remote: 打鍵で渡す経路'

/**
 * ⚠️ Our own entry is known by its mark, not by its place: with the state directory elsewhere (`NYAN_REMOTE_STATE_DIR`) the
 * one in `~/.nyan-remote/bin` was taken for the real program, and a second relay ran in between (measured 2027-01-02).
 */
export function isShim(path: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const buf = Buffer.alloc(256)
    return buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0)).split('\n')[1]?.startsWith(SHIM_LINE) === true
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** The real program of this name. ⚠️ Never our own shim: it would put a second relay in between */
export function onPath(name: string, more: readonly string[] = []): string | undefined {
  // ★ Also next to node (a claude installed with npm under nvm is there, and a service's PATH does not have it)
  for (const dir of [...(process.env.PATH ?? '').split(delimiter), dirname(process.execPath), ...more]) {
    if (!isAbsolute(dir)) continue
    const path = join(dir, name)
    if (executable(path) && !isShim(path)) return path
  }
  return undefined
}

/** The real `claude` */
export function realClaude(): string | undefined {
  const set = process.env.NYAN_REMOTE_CLAUDE_BIN
  if (set) return isAbsolute(set) && executable(set) ? set : undefined
  return onPath('claude')
}

/** The version `systemd-run --version` prints */
export function systemdVersion(output: string): number {
  return Number(/^systemd (\d+)/.exec(output)?.[1] ?? 0)
}
let version: number | undefined

/**
 * Whether a command can be given a systemd scope of its own here.
 * ⚠️ From systemd 254 on: before it there is no `--expand-environment` (`ownScope`)
 */
export function hasOwnScope(): boolean {
  if (process.platform !== 'linux' || !onPath('systemd-run')) return false
  try {
    version ??= systemdVersion(execFileSync('systemd-run', ['--version'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }))
  } catch {
    return false
  }
  if (version < 254) return false
  const runtime = process.env.XDG_RUNTIME_DIR ?? `/run/user/${userInfo().uid}`
  return existsSync(join(runtime, 'systemd', 'private'))
}

/**
 * ★ Whether a session started here goes on when nyan-team stops or restarts (an update does).
 * macOS: yes as it is. launchd ends only the job's own process group, and Claude Code's supervisor and session each have
 *   one of their own (measured 2026-12-31 on macOS 27.3 with `launchctl kickstart -k` and `bootout`).
 * Linux: only outside our cgroup (`ownScope`).
 */
export function outlivesUs(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin' || hasOwnScope()
}

/**
 * The command, moved out of this service's cgroup where that is possible.
 * ⚠️⚠️ `--expand-environment=no`: systemd puts `${VAR}` into the arguments by itself. What the person wrote is one of them,
 *    and `${NOTHING}/exit` arrived as `/exit`, past the refusal of commands (measured 2026-12-30 / codex review).
 * ⚠️ `--description`: without it systemd logs the whole command line, and with it what the person wrote (§6.2).
 */
export function ownScope(cmd: readonly string[], description = 'nyan-team: Claude Code'): string[] {
  if (!hasOwnScope()) return [...cmd]
  return ['systemd-run', '--user', '--scope', '--quiet', '--collect', '--expand-environment=no', `--description=${description}`, '--', ...cmd]
}

/**
 * The value of `CLAUDE_CONFIG_DIR` for a profile; `undefined` = leave it unset.
 * ★ The default profile keeps its settings in `~/.claude.json` when the variable is unset and in `~/.claude/.claude.json`
 *   when it is set (CLAUDE.md §5). Both can be there: the one written last is the one in use.
 */
export async function configDirVar(profile: string, home = homedir()): Promise<string | undefined> {
  // ⚠️ Absolute: the login shell is in another folder by the time it is used (`configDirs` in config.json may be relative)
  const dir = absolute(profile)
  if (dir !== join(home, '.claude')) return dir
  const at = async (p: string): Promise<number> => stat(p).then((s) => s.mtimeMs, () => -1)
  const [outside, inside] = await Promise.all([at(join(home, '.claude.json')), at(join(dir, '.claude.json'))])
  return inside > outside ? dir : undefined
}

/**
 * ★ What to type on the PC to open a background session there (shown on the phone / 2026-12-31).
 * `configDir` = `configDirVar`'s answer: the id is only known to the profile it was started with.
 */
export function attachCommand(jobId: string | undefined, configDir: string | undefined, home = homedir()): string | undefined {
  if (jobId === undefined || !JOB_ID.test(jobId)) return undefined
  if (configDir === undefined) return `claude attach ${jobId}`
  return `CLAUDE_CONFIG_DIR=${shellPath(configDir, home)} claude attach ${jobId}`
}

/** A path to be pasted into a shell */
export function shellPath(path: string, home = homedir()): string {
  // ⚠️ `~` is expanded only outside quotes: a path that needs them is written out
  if (!/^[\w@%+:,./-]+$/.test(path)) return `'${path.replaceAll("'", `'\\''`)}'`
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

/** ★ This environment without what belongs to our own service, for the profile `configDirVar` answered */
export function claudeEnv(configDir: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const k of Object.keys(env)) {
    if (/^(NYAN_REMOTE_|CLAUDE_CODE_|AGENT_NODE$|CLAUDECODE$|CLAUDE_CONFIG_DIR$|INVOCATION_ID$|JOURNAL_STREAM$|SYSTEMD_EXEC_PID$)/.test(k)) delete env[k]
  }
  if (configDir !== undefined) env.CLAUDE_CONFIG_DIR = configDir
  return env
}

/* ==================== A terminal nobody sees ==================== */

/** Closed after this long without use (`claude attach` takes about 100 MB) */
export const VIEW_IDLE_MS = 60_000
/** ★ Ready = the relay saw the TUI turn bracketed paste on (measured: 0.14 s). Later than this: not usable */
const VIEW_READY_MS = 5000

interface View {
  child: ChildProcess
  gone: Promise<void>
  ready: Promise<boolean>
  timer?: NodeJS.Timeout
  closing: boolean
  /** ⚠️ Not `child.exitCode`: that stays null when the program could not be started at all */
  ended(): boolean
}
/** ⚠️ By who the session is, not by its pid alone: a session that got a used pid must never get the old one's view */
const views = new Map<string, View>()
const keyOf = (bg: BackgroundRef): string => `${bg.pid}:${bg.procStart}:${bg.jobId}`

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function close(view: View): void {
  view.closing = true
  view.child.stdin?.end()
}

function touch(view: View): void {
  if (view.timer) clearTimeout(view.timer)
  view.timer = setTimeout(() => close(view), VIEW_IDLE_MS)
  view.timer.unref()
}

/** The announcement of a view that is ready: its keystroke socket */
async function announced(bg: BackgroundRef): Promise<string | undefined> {
  const rec = await readJsonFile<{ procStart?: unknown; socket?: unknown; paste?: unknown }>(join('panes', `${bg.pid}.json`))
  // ⚠️ `sameProcStart`: on a Mac the CLI writes "Jan  1" and the relay "Jan 1", so on days 1-9 `===` never matched
  return rec.kind === 'ok' && typeof rec.value.procStart === 'string' && sameProcStart(rec.value.procStart, bg.procStart) && rec.value.paste === true && typeof rec.value.socket === 'string' ? rec.value.socket : undefined
}

async function start(bg: BackgroundRef): Promise<View | undefined> {
  const claude = realClaude()
  if (!claude || !JOB_ID.test(bg.jobId)) return undefined
  // ⚠️ An announcement not ours (a view that was killed) points at a socket nobody reads
  await unlink(statePath(join('panes', `${bg.pid}.json`))).catch(() => undefined)
  const env = claudeEnv(await configDirVar(bg.configDir))
  // ★ The relay announces itself in the state directory: say which one
  env.NYAN_REMOTE_STATE_DIR = stateDir()
  const [cmd, ...args] = ownScope(['python3', VIEW, '--pid', String(bg.pid), '--', claude, 'attach', bg.jobId])
  // ⚠️ stdin is the leash: it closes with this process, and the view ends
  const child = spawn(cmd!, args, { env, cwd: homedir(), stdio: ['pipe', 'ignore', 'ignore'] })
  child.stdin?.on('error', () => undefined)
  let ended = false
  const gone = new Promise<void>((resolve) => {
    const end = (): void => {
      ended = true
      const mine = views.get(keyOf(bg))
      if (mine?.child === child) {
        clearTimeout(mine.timer)
        views.delete(keyOf(bg))
      }
      resolve()
    }
    child.once('exit', end)
    child.once('error', end)
  })
  const ready = (async () => {
    const until = Date.now() + VIEW_READY_MS
    while (!ended && Date.now() < until) {
      if (await announced(bg)) return true
      await wait(40)
    }
    if (!ended) child.stdin?.end()
    return false
  })()
  return { child, gone, ready, closing: false, ended: () => ended }
}

const opening = new Map<string, Promise<View | undefined>>()

/**
 * ★ Make sure keystrokes can reach this background session; its keystroke socket, or `undefined`.
 * One view per session, shared by whoever sends; every use keeps it open for another minute.
 */
export async function openView(bg: BackgroundRef): Promise<string | undefined> {
  const key = keyOf(bg)
  const now = views.get(key)
  if (now?.closing) {
    // ⚠️ Let it finish: on its way out the relay takes back the announcement, which would be the new view's by then
    await Promise.race([now.gone, wait(4000)])
  }
  let view = views.get(key)
  if (view?.closing) return undefined
  if (!view) {
    let p = opening.get(key)
    if (!p) {
      p = start(bg).finally(() => opening.delete(key))
      opening.set(key, p)
    }
    view = await p
    if (!view || view.ended()) return undefined
    views.set(key, view)
  }
  touch(view)
  const socket = (await view.ready) ? await announced(bg) : undefined
  // ⚠️ Running but not announced (the view of an agent that just restarted took the announcement with it): not kept, or
  //    every later send would find it and fail. The next one opens another
  if (!socket) close(view)
  return socket
}

/* ==================== Ending one ==================== */

/** Run the CLI for this profile. ⚠️ Never throws. ⚠️ `output` may quote what the person wrote: read it, never log it (§6.2) */
export function runClaude(cmd: readonly string[], opts: { env: NodeJS.ProcessEnv; cwd?: string; timeoutMs: number }): Promise<{ ok: boolean; code: number | string | null; timedOut: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      cmd[0]!,
      cmd.slice(1),
      { env: opts.env, cwd: opts.cwd ?? homedir(), timeout: opts.timeoutMs,
        // ⚠️ An interactive bash ignores SIGTERM: one stuck in its rc files would never end, and nothing could be started
        //    any more (`starting` in routes/start.ts / codex review)
        killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => resolve({ ok: !err, code: err ? (err.code ?? null) : 0, timedOut: Boolean(err && child.killed), output: `${stdout}\n${stderr}` }),
    )
    child.stdin?.end()
  })
}

/**
 * ★ End a background session (`claude stop`). ⚠️ `/exit` typed into it does not (measured 2026-12-30: the session stayed).
 * The conversation is kept: it can be opened again on the PC.
 */
export async function stopBackground(bg: BackgroundRef): Promise<boolean> {
  const claude = realClaude()
  if (!claude || !JOB_ID.test(bg.jobId)) return false
  const res = await runClaude(ownScope([claude, 'stop', bg.jobId]), { env: claudeEnv(await configDirVar(bg.configDir)), timeoutMs: 8000 })
  if (!res.ok) console.log(`[background] claude stop failed job=${bg.jobId} exit=${res.code}`)
  return res.ok
}
