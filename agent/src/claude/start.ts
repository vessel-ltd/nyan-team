// Start a new Claude Code session from the phone (2026-12-30 / docs/ARCHITECTURE.md §9.14).
//
// ⚠️⚠️ What this changes: until now a stolen phone could only act on sessions someone had opened on the PC. With this on, it
//    can work on the PC at any time. What balances it (⚠️ do not take any of these away):
//   1. **It can be turned off on the PC only** (`nyan new-session off` = `"start": { "enabled": false }` in `config.json`), and
//      that holds at once. The phone cannot change it. On by default from 2026-12-31 (user decision): with a session left
//      open a stolen phone can work on the PC anyway, and while it was off nobody noticed the feature.
//   2. **Only folders the person already trusts in Claude Code on this PC**, picked from a list. The phone sends the
//      entry's id and never a path (`startSession` looks it up in a list built again right then). Trust is not given here.
//   3. **The permission mode is always `auto`**, never what the phone asks for: no way to start one that skips every check.
//      ★ `default` until 1.0.17; changed on 2026-12-31 (user decision) to what `claude` itself starts with in a terminal
//      (Claude Code 2.1.283+). Its classifier refuses risky actions without asking. Where auto cannot be used, Claude Code
//      falls back to asking (its docs).
//   4. A text starting with `/` or `!` is refused, as everywhere.
//   5. The log says which device started it (`by=…`), never what was written.
//
// ★ Claude Code runs it (`claude --bg`): the agent owns no worker (CLAUDE.md §1.5). It is started through the person's own
//   login shell, so it has the same PATH and variables as one opened in a terminal.

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import type { StartAccount, StartFolder } from '../../../shared/types.ts'
import { startSetting } from '../config.ts'
import { claudeEnv, configDirVar, JOB_ID, outlivesUs, ownScope, realClaude, runClaude } from './background.ts'
import type { ConfigDir } from './configDirs.ts'
import { readIndexEntriesDetailed } from './sessionIndex.ts'

/** Folders offered per profile (the ones used last) */
export const MAX_FOLDERS = 50
const MAX_CLAUDE_JSON = 20 * 1024 * 1024
/** ⚠️ Smaller than this it is not a real settings file, and starting Claude Code there would write a new one (CLAUDE.md §5) */
const MIN_CLAUDE_JSON = 1024
const START_TIMEOUT_MS = 20_000

export type StartUnavailable = 'off' | 'platform' | 'no-claude'

/**
 * Whether this PC can start sessions.
 * ⚠️ `platform`: only where the session outlives a restart of nyan-team (`outlivesUs`).
 */
export async function startUnavailable(): Promise<StartUnavailable | undefined> {
  if (!(await startSetting()).enabled) return 'off'
  return startUnsupported()
}

/** The same, whatever the setting says */
export function startUnsupported(): Exclude<StartUnavailable, 'off'> | undefined {
  if (!outlivesUs()) return 'platform'
  if (!realClaude()) return 'no-claude'
  return undefined
}

/** The folders marked as trusted in a `.claude.json` ("Do you trust the files in this folder?" answered yes) */
export function trustedFolders(raw: unknown): string[] {
  const projects = raw && typeof raw === 'object' ? (raw as { projects?: unknown }).projects : undefined
  if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return []
  return Object.entries(projects)
    .filter(([path, v]) => isAbsolute(path) && v && typeof v === 'object' && (v as { hasTrustDialogAccepted?: unknown }).hasTrustDialogAccepted === true)
    .map(([path]) => path)
}

/** What the phone sends back for a folder. ⚠️ Only ever compared with the ids of a list built here */
export function folderId(path: string): string {
  return createHash('sha256').update(path).digest('base64url').slice(0, 22)
}

/** The directory Claude Code keeps a folder's conversations in (its time = when one was last started there) */
function projectDir(dir: ConfigDir, path: string): string {
  return join(dir.projectsDir, path.replace(/[^A-Za-z0-9]/g, '-'))
}

export interface Folder extends StartFolder {
  /** ⚠️ Never sent */
  dir: string
}

/** ★ A trusted folder as the phone lists it. `undefined` when it is not there any more */
export async function listedFolder(path: string, lastUsed: string | undefined): Promise<Folder | undefined> {
  if (!(await stat(path).then((s) => s.isDirectory(), () => false))) return undefined
  const home = homedir()
  return {
    id: folderId(path),
    name: basename(path) || path,
    path: path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path,
    ...(lastUsed ? { lastUsed } : {}),
    dir: path,
  }
}

/** ⚠️ `inside` = `configDirVar`'s answer, asked once by the caller: what is read here and what is started must be the same */
async function foldersOf(dir: ConfigDir, inside: string | undefined): Promise<Folder[]> {
  const file = join(inside ?? homedir(), '.claude.json')
  let raw: unknown
  try {
    const s = await stat(file)
    if (s.size < MIN_CLAUDE_JSON || s.size > MAX_CLAUDE_JSON) return []
    raw = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return []
  }
  const found = await Promise.all(
    trustedFolders(raw).map(async (path): Promise<Folder | undefined> => {
      const used = await stat(projectDir(dir, path)).then((s) => s.mtimeMs, () => 0)
      return listedFolder(path, used > 0 ? new Date(used).toISOString() : undefined)
    }),
  )
  return found
    .filter((f): f is Folder => f !== undefined)
    .sort((a, b) => (b.lastUsed ?? '').localeCompare(a.lastUsed ?? '') || a.path.localeCompare(b.path))
    .slice(0, MAX_FOLDERS)
}

/** ★ What can be picked. A profile with no trusted folder is left out (nothing could be started there) */
export async function startAccounts(dirs: ConfigDir[]): Promise<StartAccount[]> {
  const out: StartAccount[] = []
  for (const dir of dirs) {
    const folders = await foldersOf(dir, await configDirVar(dir.dir))
    if (folders.length === 0) continue
    out.push({
      account: dir.account,
      ...(dir.loginCached ? { login: dir.loginCached } : {}),
      folders: folders.map(({ dir: _dir, ...f }) => f),
    })
  }
  return out
}

/**
 * Runs in the person's login shell: `$1` folder, `$2` CLAUDE_CONFIG_DIR ('' = unset), then the command.
 * ⚠️ After their rc files, which may `cd` or set the variable.
 */
const LAUNCH = 'cd -- "$1" || exit 97; if [ -n "$2" ]; then export CLAUDE_CONFIG_DIR="$2"; else unset CLAUDE_CONFIG_DIR; fi; shift 2; exec "$@"'

/** ⚠️ bash and zsh take the same script; any other shell: bash, unless the caller's script runs in it too (`also`) */
export function loginShell(shell: string | null = userInfo().shell, also: readonly string[] = []): string {
  return shell && isAbsolute(shell) && ['bash', 'zsh', ...also].includes(basename(shell)) ? shell : '/bin/bash'
}

/** ★ The arguments of `claude`. ⚠️⚠️ `--` right before the text: `--mcp-config` takes every word after it (measured) */
export function claudeArgs(text: string, mcpConfig?: string): string[] {
  return [
    '--bg',
    '--permission-mode',
    'auto',
    // ★ Work in the folder that was picked: by default a background session moves to a git worktree of its own (measured off)
    '--settings',
    '{"worktree":{"bgIsolation":"none"}}',
    ...(mcpConfig ? ['--mcp-config', mcpConfig] : []),
    '--',
    text,
  ]
}

/** The id `claude --bg` prints ("backgrounded · 1a2b3c4d · name") */
export function parseJobId(output: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const plain = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
  const id = /^backgrounded\s+\S+\s+([0-9a-f]{8})\b/m.exec(plain)?.[1]
  return id !== undefined && JOB_ID.test(id) ? id : undefined
}

/** `not-running`: Codex only (nobody opened it since the PC started) */
export type StartFailure = 'off' | 'no-folder' | 'not-trusted' | 'not-running' | 'failed' | 'unsure'
export type StartOutcome = { ok: true; jobId: string; sessionId?: string } | { ok: false; reason: StartFailure }

/** The session the CLI started, once it is in the index */
async function sessionOf(dir: ConfigDir, jobId: string, forMs: number): Promise<string | undefined> {
  const until = Date.now() + forMs
  for (;;) {
    const read = await readIndexEntriesDetailed(dir)
    const hit = read?.entries.find((e) => e.kind === 'bg' && e.jobId === jobId)
    if (hit) return hit.sessionId
    if (Date.now() >= until) return undefined
    await new Promise((r) => setTimeout(r, 150))
  }
}

/** ⚠️ `text` was checked by the route (not empty, not a command, not too long) */
export async function startSession(dir: ConfigDir, folder: string, text: string, run: typeof runClaude = runClaude): Promise<StartOutcome> {
  // ⚠️⚠️ The list is built again here: a folder no longer trusted (or gone) since the phone read it is refused
  const configDir = await configDirVar(dir.dir)
  const picked = (await foldersOf(dir, configDir)).find((f) => f.id === folder)
  const claude = realClaude()
  if (!picked) return { ok: false, reason: 'no-folder' }
  if (!claude) return { ok: false, reason: 'failed' }
  // ⚠️ Again right before it runs: turned off while this request was waiting (codex review)
  const { enabled, mcpConfig } = await startSetting()
  if (!enabled) return { ok: false, reason: 'off' }
  const res = await run(
    ownScope([loginShell(), '-lic', LAUNCH, 'nyan-team', picked.dir, configDir ?? '', claude, ...claudeArgs(text, mcpConfig)]),
    { env: claudeEnv(configDir), timeoutMs: START_TIMEOUT_MS },
  )
  const jobId = parseJobId(res.output)
  if (!jobId) {
    if (/not trusted/i.test(res.output)) return { ok: false, reason: 'not-trusted' }
    // ⚠️⚠️ Never its output: it may quote what the person wrote, whole or in part (codex review / §6.2)
    console.log(`[start] claude --bg did not start: exit=${res.code}${res.timedOut ? ' (timed out)' : ''}`)
    return { ok: false, reason: res.timedOut ? 'unsure' : 'failed' }
  }
  const sessionId = await sessionOf(dir, jobId, 4000)
  return { ok: true, jobId, ...(sessionId ? { sessionId } : {}) }
}
