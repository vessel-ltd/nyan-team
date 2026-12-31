// Start a session from the phone (2026-12-30 / `claude/start.ts` has the rules this feature stands on).
//
// ⚠️ Authentication goes through the single place in index.ts (auth.ts). Do not look at identity here except for the log.
// ⚠️ Starting is POST only (a link must not start anything).

import type { StartOptions, StartResult } from '../../../shared/types.ts'
import { commandLikeMessage } from '../../../shared/types.ts'
import { t } from '../../../shared/i18n.ts'
import { actorOf } from '../auth.ts'
import { stopBackground, type BackgroundRef } from '../claude/background.ts'
import { discoverConfigDirs } from '../claude/configDirs.ts'
import { failureMessage, validateText } from '../claude/inbox.ts'
import { commandMessage, dismissDialog, scanPanes, serializeBySession, type DismissFailure } from '../claude/keys.ts'
import { aliveProcStartFreshSync, sameProcStart } from '../claude/sessionIndex.ts'
import { startAccounts, startSession, startUnavailable, type StartFailure, type StartUnavailable } from '../claude/start.ts'
import { config } from '../config.ts'
import { broadcast } from '../events.ts'
import { hasPendingForSession } from '../permission.ts'
import { HttpError, readJsonBody, type Ctx } from '../router.ts'
import { inboxRefusal } from './message.ts'

const UNAVAILABLE: Record<StartUnavailable, () => string> = {
  off: () =>
    t(
      'この PC では、スマホからセッションを始める機能がオフです（PC で nyan new-session on を打つとオンになります）。',
      'Starting sessions from the phone is off on this PC (turn it on with nyan new-session on, on the PC).',
    ),
  platform: () => t('この PC では、まだスマホからセッションを始められません。', 'Sessions cannot be started from the phone on this PC yet.'),
  'no-claude': () => t('この PC で claude が見つかりません。', 'claude was not found on this PC.'),
}

const FAILURE: Record<StartFailure, () => [number, string]> = {
  off: () => [403, UNAVAILABLE.off()],
  'no-folder': () => [409, t('そのフォルダは選べなくなりました。選び直してください。', 'That folder can no longer be picked. Choose again.')],
  'not-trusted': () => [
    409,
    t(
      'そのフォルダは、まだ信頼されていません。PC のそのフォルダで一度 claude を起動して「信頼する」を選んでください。',
      'That folder is not trusted yet. Run claude there once on the PC and accept the trust prompt.',
    ),
  ],
  failed: () => [502, t('始められませんでした。PC のそのフォルダで claude を起動できるか確かめてください。', 'Could not start it. Check on the PC that claude starts in that folder.')],
  unsure: () => [
    504,
    t('始まったか確かめられませんでした。もう一度始める前に、一覧に出ていないか見てください。', 'Could not tell whether it started. Check the list before starting again.'),
  ],
}

async function ready(): Promise<void> {
  const why = await startUnavailable()
  if (why) throw new HttpError(why === 'off' ? 403 : 409, UNAVAILABLE[why]())
}

export async function startOptions(): Promise<StartOptions> {
  await ready()
  return { tools: [{ tool: 'claude', accounts: await startAccounts(await discoverConfigDirs(config().configDirs)) }] }
}

/** ⚠️ One at a time: a double tap, or two phones, must not start two */
let starting = false

export async function startRoute(ctx: Ctx): Promise<StartResult> {
  await ready()
  const body = await readJsonBody<{ tool?: unknown; account?: unknown; folder?: unknown; text?: unknown }>(ctx.req)
  if (body.tool !== 'claude') throw new HttpError(400, t('その種類のセッションは始められません。', 'That kind of session cannot be started.'))
  const text = typeof body.text === 'string' ? body.text.trim() : ''
  if (inboxRefusal(text)) throw new HttpError(400, commandLikeMessage())
  const bad = validateText(text)
  if (bad) throw new HttpError(400, failureMessage(bad))
  // ⚠️ A NUL cannot be in an argument (spawn throws)
  if (text.includes('\0')) throw new HttpError(400, failureMessage('empty'))
  if (starting) throw new HttpError(429, t('いま別のセッションを始めているところです。', 'Another session is being started right now.'))
  starting = true
  try {
    const dir = (await discoverConfigDirs(config().configDirs)).find((d) => d.account === body.account)
    const res = dir && typeof body.folder === 'string' ? await startSession(dir, body.folder, text) : ({ ok: false, reason: 'no-folder' } as const)
    // ★ Who did it, on failures too (rule 5). ⚠️ Never the text
    console.log(`[start] ${res.ok ? `started job=${res.jobId}` : `not started reason=${res.reason}`} account=${dir?.account ?? '?'} by=${actorOf(ctx.identity)} ${text.length} chars`)
    if (!res.ok) throw new HttpError(...FAILURE[res.reason]())
    const at = new Date().toISOString()
    broadcast({ type: 'sessions-changed', at })
    return { ok: true, at, ...(res.sessionId ? { sessionId: res.sessionId } : {}) }
  } finally {
    starting = false
  }
}

const DISMISS: Record<DismissFailure, () => [number, string]> = {
  'pending-approval': () => [409, t('スマホに承認カードが出ています。カードに答えてください。', 'There is an approval card on the phone. Answer the card.')],
  'not-waiting': () => [409, t('閉じるものがありません（もう進んでいるかもしれません）。', 'There is nothing to close (it may have moved on).')],
  'too-soon': () => [429, t('いま閉じる合図を送ったところです。', 'The signal to close it was just sent.')],
  unreachable: () => [502, t('このセッションの画面を開けませんでした。', 'Could not open the screen of this session.')],
}

/** ★ Close the dialog a background session is stuck on (`dismissDialog`). ⚠️ Takes no body: the key is fixed */
export async function sessionDismiss(ctx: Ctx): Promise<{ ok: true; at: string }> {
  const sessionId = ctx.params['id']
  if (!sessionId) throw new HttpError(400, t('session id が必要です', 'A session id is required.'))
  const res = await dismissDialog(await discoverConfigDirs(config().configDirs), sessionId, { hasPendingApproval: () => hasPendingForSession(sessionId) })
  console.log(`[control] dismiss ${res.ok ? 'sent' : `not sent (${res.reason})`} session=${sessionId.slice(0, 8)} by=${actorOf(ctx.identity)}`)
  if (!res.ok) throw new HttpError(...DISMISS[res.reason]())
  const at = new Date().toISOString()
  broadcast({ type: 'sessions-changed', at })
  return { ok: true, at }
}

/**
 * ★ "End session" for a background session (`claude stop`). `undefined` = not a background one: the `/exit` route follows.
 * ⚠️ Refused under an approval card, as `/exit` is. ⚠️ In the same queue as keystrokes: never between a text and its Enter.
 */
export async function endBackground(sessionId: string, stop: (bg: BackgroundRef) => Promise<boolean> = stopBackground): Promise<true | undefined> {
  const find = async (): Promise<BackgroundRef | undefined> =>
    (await scanPanes(await discoverConfigDirs(config().configDirs), aliveProcStartFreshSync, sessionId)).bySession.get(sessionId)?.bg
  // ★ Asked outside the queue first: an ordinary session's `/exit` keeps the place in the queue it always had
  const first = await find()
  if (!first) return undefined
  // ⚠️ Not in the index the second time is not "ended": the CLI may be rewriting its entry right then (codex review)
  // ⚠️ `sameProcStart`: a Mac's index pads a single-digit day (`background.ts`)
  const running = (): boolean => {
    const now = aliveProcStartFreshSync(first.pid)
    return typeof now === 'string' && sameProcStart(now, first.procStart)
  }
  return serializeBySession(sessionId, async () => endNow(sessionId, (await find()) ?? (running() ? first : undefined), stop))
}

async function endNow(sessionId: string, bg: BackgroundRef | undefined, stop: (bg: BackgroundRef) => Promise<boolean>): Promise<true | undefined> {
  // Ended meanwhile: what was asked for is done
  if (!bg) return true
  if (hasPendingForSession(sessionId)) throw new HttpError(409, commandMessage('pending-approval'))
  if (!(await stop(bg))) throw new HttpError(502, t('終了できませんでした。もう一度試してください。', 'Could not end it. Try again.'))
  return true
}
