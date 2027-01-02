// ★★ The endpoint that runs slash commands from the table (`/compact` / `/exit`) — HANDOFF 5.0-w.
//
// ## Why "a table + a dedicated endpoint"
//
// Free text (`/sessions/:id/message`) **refuses** a body starting with `/` or `!` (2026-11-10; the old
// "one space prepended" stopped working when the CLI began trimming first). Break that and the phone's input box becomes
// **the TUI's command line** (`/exit` and `!rm` could both be typed).
// ⇒ What may run is **enumerated in a table**, and runs **only through this endpoint**.
//
// ## What this endpoint guards (⚠️ all by structure, not by branches)
//
//   1. ⚠️⚠️ **Take no characters from the body.** Only `id` is received; the characters sent
//      live in the agent-side table (`SLASH_COMMANDS`) (same reason approvals never accept `updatedInput`)
//   2. ⚠️⚠️ **Never fall back to the inbox.** This file does **not know** `inbox.ts`. A `/compact` that lands there
//      is **executed** by the receiving model as "a request from a peer" (measured 2026-08-24)
//   3. Refuse while an approval card is shown (the input is passed from here; `keys.ts` has no default for it)
//   4. ⚠️ Also refuse while the CLI shows a dialog and waits (`findPane` returns `waiting`)
//   5. ⚠️ **Confirmation is on the UI side** (the agent cannot confirm). `/exit` is **irreversible**
//      (the session disappears = pending approvals disappear too), so the wording is in `web/src/ui/commands.ts`
//
// ⚠️ Authentication goes through the single place in index.ts (auth.ts). Do not look at identity here (CLAUDE.md discipline 3).
// ⚠️ Being POST, it rides the existing Origin check (CSRF). **Never register it as GET**
//    (merely getting someone to follow a link could end another person's session).

import { SLASH_COMMANDS, sendCommandToSession, type CommandFailure } from '../claude/keys.ts'
import { discoverConfigDirs } from '../claude/configDirs.ts'
import type { CommandId, CommandResult } from '../../../shared/types.ts'
import { config } from '../config.ts'
import { broadcast } from '../events.ts'
import { hasPendingForSession } from '../permission.ts'
import { HttpError, readJsonBody, type Ctx } from '../router.ts'
import { t } from '../../../shared/i18n.ts'
import { isCodexSessionId, type CodexEndResult, type CodexSendResult } from '../codex/daemon.ts'
import type { CodexRowEnd } from '../codex/run.ts'
import { shortSessionId } from '../codex/ids.ts'
import { codexCompact, codexEnd, codexLists } from '../codex/run.ts'
import { AGY_END_REFUSAL, AGY_SEND_REFUSAL, compactAgy, endAgy } from '../agy/keys.ts'
import { AGY_PREFIX, conversationOf } from '../agy/sessions.ts'
import { agyInTime } from './interrupt.ts'
import { endBackground } from './start.ts'

/**
 * Failure category → HTTP. ★ It is a `Record<CommandFailure, number>`, so **a new reason fails the type check**.
 * ⚠️ The body text is built by `commandMessage` in `keys.ts` (do not write wording in two places).
 */
export const COMMAND_STATUS: Record<CommandFailure, number> = {
  // The other side's state (wait / look at the PC). ⇒ pressing again may succeed
  'pending-approval': 409,
  waiting: 409,
  'no-relay': 409,
  broken: 409,
  unverified: 409,
  ambiguous: 409,
  // ★ Rapid repeats (operations that poke the TUI: once per 1.5 s)
  'too-soon': 429,
  // That session no longer exists
  'not-found': 404,
  // The relay (window) does not respond / was cut off midway
  unreachable: 502,
  partial: 502,
}

/**
 * ★★ Extract `id` from the received body. **This is the only entry point.**
 *
 * ⚠️⚠️ Never pass `body.id` through as a string (that would make it
 *    "an endpoint where the phone can type any command"). Match it against the table's keys and
 *    **narrow it to `CommandId` before** passing it on.
 * ⚠️⚠️ **Take the whole body** (codex 2026-08-25, medium #1 / low #2). Two reasons:
 *    1. `body.id` **picks up inherited properties**. If `Object.prototype.id` is polluted,
 *       **an empty JSON `{}` becomes `/exit`** (reproduced). ⇒ require `Object.hasOwn`
 *    2. If the body is `null` (`JSON.parse('null')`), `body.id` is a **TypeError → 500**.
 *       ⇒ check "is it an object" here first (return 400)
 * ⚠️ Surrounding whitespace is **neither added nor trimmed** (`' compact '` is not in the table, so it is refused).
 */
export function toCommandId(body: unknown): CommandId | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  if (!Object.hasOwn(body, 'id')) return undefined
  const raw = (body as { id: unknown }).id
  if (typeof raw !== 'string') return undefined
  return Object.hasOwn(SLASH_COMMANDS, raw) ? (raw as CommandId) : undefined
}

/** Codex rows: what the phone is told when a compaction is not sent (by reason) */
const CODEX_COMPACT_REFUSAL: Record<Exclude<CodexSendResult, { ok: true }>['reason'], () => [number, string]> = {
  'not-listed': () => [409, t('この Codex のセッションは、いま開かれていません。', 'This Codex session is not open right now.')],
  busy: () => [
    409,
    t(
      'Codex が応答中か、承認を待っています（圧縮すると止まってしまうので送りません）。終わってから押してください。',
      'Codex is working or waiting for an approval (compacting would stop it, so nothing was sent). Press again when it has finished.',
    ),
  ],
  failed: () => [409, t('Codex に圧縮を頼めませんでした。PC の画面を確認してください。', 'Could not ask Codex to compact. Check the screen on the PC.')],
}

const CODEX_END_REFUSAL: Record<Exclude<CodexEndResult, { ok: true }>['reason'], () => [number, string]> = {
  'not-listed': () => [409, t('この Codex のセッションは、いま開かれていません。', 'This Codex session is not open right now.')],
  busy: () => [
    409,
    t(
      'Codex が応答中か、承認を待っています。止めるか、終わってから終了してください。',
      'Codex is working or waiting for an approval. Stop it, or wait until it has finished, then end it.',
    ),
  ],
  failed: () => [409, t('Codex を終了できませんでした。もう一度試してください。', 'Could not end it. Try again.')],
  // ★ It is an ordinary one by now (its mark went with the close): the next press leaves it in the archive
  reopened: () => [
    409,
    t(
      'PC の Codex の画面で開いているため、その画面がすぐ開き直しました。閉じるには、もう一度「終了する」を押してください。',
      'It is open in a Codex window on the PC, which opened it again at once. To close it, end it once more.',
    ),
  ],
  unsure: () => [
    409,
    t(
      '閉じたか確かめられませんでした。一覧で確かめてください。一覧にも履歴にも無いときは、PC の codex unarchive で戻せます。',
      'Could not tell whether it was closed. Check the list. If it is neither there nor in the history, codex unarchive on the PC brings it back.',
    ),
  ],
}

/**
 * ★★ A table command for a Codex thread (2026-11-16 / docs/CODEX.md §5.8). `undefined` when the id is not a Codex row.
 *
 * `compact` by the daemon (`thread/compact/start`): no keystrokes, no inbox, nothing typed on the PC.
 * ⚠️⚠️ Only while the thread is idle (`compact` in `daemon.ts`): the daemon aborts a running or waiting turn to compact.
 * ★ `exit` ends it (`codexEnd` / 2027-01-01), also one that is open on the PC: its screen there then offers to go on.
 * ⚠️ A Codex row id that no line lists now is "not open" — never handed to the Claude routes (same as `codexStop`).
 */
export async function codexCommand(
  sessionId: string,
  id: CommandId,
  /** ★ Injected in tests */
  codex: { lists(id: string): boolean; compact(id: string): Promise<CodexSendResult | undefined>; end: EndCodex } = {
    lists: codexLists,
    compact: codexCompact,
    end: codexEnd,
  },
): Promise<CommandResult | undefined> {
  if (!codex.lists(sessionId) && !isCodexSessionId(sessionId)) return undefined
  if (id === 'exit') return endCodex(sessionId, codex.end)
  if (id !== 'compact') throw new HttpError(400, t('Codex のセッションでは使えません。', 'Not available for Codex sessions.'))
  const res: CodexSendResult = (await codex.compact(sessionId)) ?? { ok: false, reason: 'not-listed' }
  const short = shortSessionId(sessionId)
  if (!res.ok) {
    console.log(`[codex] compact not sent thread=${short} reason=${res.reason}${res.detail ? ` (${res.detail})` : ''}`)
    const [status, message] = CODEX_COMPACT_REFUSAL[res.reason]()
    throw new HttpError(status, message)
  }
  const at = new Date().toISOString()
  broadcast({ type: 'sessions-changed', at })
  console.log(`[codex] asked thread=${short} to compact`)
  return { ok: true, at, id }
}

type EndCodex = (id: string) => Promise<CodexRowEnd | undefined>

async function endCodex(sessionId: string, end: EndCodex): Promise<CommandResult> {
  const res: CodexRowEnd = (await end(sessionId)) ?? { ok: false, reason: 'not-listed' }
  const short = shortSessionId(sessionId)
  if (!res.ok) {
    console.log(`[codex] not ended thread=${short} reason=${res.reason}${res.detail ? ` (${res.detail})` : ''}`)
    throw new HttpError(...CODEX_END_REFUSAL[res.reason]())
  }
  const at = new Date().toISOString()
  broadcast({ type: 'sessions-changed', at })
  console.log(`[codex] ended thread=${short}${res.window ? ' (open on the PC: left in the archive of Codex)' : res.kept ? '' : ' ⚠️ its record is still in the archive of Codex (codex unarchive)'}`)
  if (!res.kept && !res.window) {
    // ⚠️ Ended all the same, but "Ended" alone would leave the person looking for it
    throw new HttpError(409, t('会話は閉じましたが、記録が Codex のアーカイブに残りました。PC の codex unarchive で戻せます。', 'It was closed, but its record stayed in the archive of Codex. codex unarchive on the PC brings it back.'))
  }
  return { ok: true, at, id: 'exit', ...(res.window ? { window: true as const, ...(res.attach ? { attach: res.attach } : {}) } : {}) }
}

/**
 * ★★ A table command for an agy conversation (2026-11-22 / docs/AGY.md §12). `undefined` when the id is not an agy row.
 * Only `compact`, typed through its relay against the screen (`compactAgy`); ⚠️ an `agy-` id never reaches the Claude
 * route (same as `agyMessage` / `agyInterrupt`).
 * ★ `exit` ends the agy itself, with nothing typed (`endAgy` / 2027-01-02).
 */
export async function agyCommand(sessionId: string, id: CommandId, compact: typeof compactAgy = compactAgy, end: typeof endAgy = endAgy): Promise<CommandResult | undefined> {
  if (!sessionId.startsWith(AGY_PREFIX)) return undefined
  const conv = conversationOf(sessionId)
  if (conv === undefined) throw new HttpError(404, t('この agy の会話は見つかりません。', 'This agy conversation was not found.'))
  if (id === 'exit') {
    const res = await agyInTime(end(conv))
    console.log(`[agy] ${res.ok ? 'ended' : `not ended (${res.reason})`} conversation=${conv.slice(0, 8)}`)
    if (!res.ok) throw new HttpError(...AGY_END_REFUSAL[res.reason ?? 'not-ended']())
    const at = new Date().toISOString()
    broadcast({ type: 'sessions-changed', at })
    return { ok: true, at, id, attach: `agy --conversation=${conv}` }
  }
  if (id !== 'compact') throw new HttpError(400, t('agy の会話では使えません。', 'Not available for agy conversations.'))
  // ★ Answered within the phone's 10 s (`agyInTime`; the compaction types nothing past its own deadline)
  const res = await agyInTime(compact(conv))
  const short = conv.slice(0, 8)
  if (!res.ok) {
    console.log(`[agy] compact not sent conversation=${short} reason=${res.reason}`)
    const [status, message] = res.reason ? AGY_SEND_REFUSAL[res.reason]() : [500, t('実行できませんでした', 'Could not run the command.')]
    throw new HttpError(status, message)
  }
  const at = new Date().toISOString()
  broadcast({ type: 'sessions-changed', at })
  console.log(`[agy] typed /compact into conversation=${short}`)
  return { ok: true, at, id }
}

export async function sessionCommand(ctx: Ctx): Promise<CommandResult> {
  const sessionId = ctx.params['id']
  if (!sessionId) throw new HttpError(400, t('session id が必要です', 'A session id is required.'))
  // ⚠️ Only the **id** is read from the body (the characters sent live in the table)
  const body = await readJsonBody<unknown>(ctx.req)
  const id = toCommandId(body)
  if (!id) throw new HttpError(400, t('知らないコマンドです', 'Unknown command.'))
  // ★ A Codex thread is compacted by its daemon; `undefined` = not a Codex row, so the Claude route follows
  const viaCodex = await codexCommand(sessionId, id)
  if (viaCodex) return viaCodex
  // ★ An agy conversation: `/compact` typed through its relay, or ended; `undefined` = not an agy row
  const viaAgy = await agyCommand(sessionId, id)
  if (viaAgy) return viaAgy

  // ★ A background session ends with `claude stop`: `/exit` typed into its terminal does not end it
  if (id === 'exit' && (await endBackground(sessionId))) {
    const at = new Date().toISOString()
    broadcast({ type: 'sessions-changed', at })
    console.log(`[command] ended background session=${sessionId.slice(0, 8)}`)
    return { ok: true, at, id }
  }

  const dirs = await discoverConfigDirs(config().configDirs)
  const res = await sendCommandToSession(dirs, sessionId, id, {
    // ⚠️ **Pass a function** (a value read once goes stale; make it re-read after resolving the destination)
    hasPendingApproval: () => hasPendingForSession(sessionId),
  })
  if (!res.ok) {
    // ⚠️⚠️ Never fall back to the inbox here (point 2 above). **Return the reason and stop**
    const status = res.reason ? COMMAND_STATUS[res.reason] : 500
    throw new HttpError(status, res.message ?? t('実行できませんでした', 'Could not run the command.'))
  }
  // ★ Running it changes state (`/exit` removes it from the list). Make clients refetch
  const at = new Date().toISOString()
  broadcast({ type: 'sessions-changed', at })
  console.log(t(`[command] ${SLASH_COMMANDS[id]} を送りました session=${sessionId.slice(0, 8)}`, `[command] Sent ${SLASH_COMMANDS[id]} session=${sessionId.slice(0, 8)}`))
  return { ok: true, at, id }
}
