// Start Codex's background server when the person asks for it from the phone (2027-01-01 / user decision / docs/CODEX.md §8).
//
// ⚠️⚠️ Only on that press (`POST /start/codex`): the line to the daemon never starts one by itself (`daemon.ts` rule 1).
// ★ It is Codex's own command (`codex app-server daemon start`), the same server a plain `codex` starts for itself; where one
//   is running already it changes nothing. It is run through the person's login shell in an environment without ours: every
//   later Codex on this PC shares what the server was started with (its PATH is the one commands run with).
// ⚠️ Only where the server outlives a restart of nyan-team (`outlivesUs`): an update must not end the person's conversations.

import { homedir } from 'node:os'
import { join } from 'node:path'
import { claudeEnv, outlivesUs, ownScope, runClaude } from '../claude/background.ts'
import { loginShell } from '../claude/start.ts'

export type LaunchResult = 'ok' | 'no-codex' | 'failed'

/** ⚠️ Long: the first start ever copies Codex's package (about 500 MB), and killing it half way helps nobody */
const LAUNCH_TIMEOUT_MS = 120_000

/**
 * ⚠️ Words bash, zsh and fish all read the same: the shell is the person's own, since `codex` may be on its PATH only
 *    (`fish_add_path` / codex review). `env` exits with 127 when there is no codex.
 * ⚠️ The home comes as a variable and is set after their rc files, which may set CODEX_HOME.
 */
const HOME_VAR = 'NYAN_CODEX_HOME'
export const launchScript = (named: boolean): string =>
  `cd; exec env -u ${HOME_VAR} ${named ? `CODEX_HOME="$${HOME_VAR}"` : '-u CODEX_HOME'} codex app-server daemon start`

export const canLaunchCodex = (): boolean => outlivesUs()

export async function launchCodex(homeDir: string, run: typeof runClaude = runClaude, home = homedir(), shell?: string): Promise<LaunchResult> {
  const named = homeDir !== join(home, '.codex')
  const res = await run(ownScope([loginShell(shell, ['fish']), '-lic', launchScript(named)], 'nyan-team: Codex'), {
    env: { ...claudeEnv(undefined), ...(named ? { [HOME_VAR]: homeDir } : {}) },
    timeoutMs: LAUNCH_TIMEOUT_MS,
  })
  if (res.ok) return 'ok'
  // ⚠️ Not its output: it comes after whatever the person's rc files print
  console.log(`[start] codex app-server daemon start failed: exit=${res.code}${res.timedOut ? ' (timed out)' : ''}`)
  return res.code === 127 ? 'no-codex' : 'failed'
}
