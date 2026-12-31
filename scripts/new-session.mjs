#!/usr/bin/env node
// ★ `nyan new-session [on|off]`: whether the phone can start new sessions on this PC (2026-12-31 / `agent/src/claude/start.ts`).
//
// ⚠️ It writes `config.json` and restarts nothing: the agent reads the setting from the file every time it matters
//    (`startSetting`). A restart would drop the approvals being waited for.
// ⚠️⚠️ "Written" is not "in effect": an agent from before 2026-12-31 reads it at startup only. ⇒ What is reported is what the
//    running agent answers afterwards.

import { homedir } from 'node:os'
import { inspectConfig, saveStartEnabled, startSetting } from '../agent/src/config.ts'
import { startUnsupported } from '../agent/src/claude/start.ts'
import { stateDir } from '../agent/src/state.ts'
import { t } from '../shared/i18n.ts'
import { isMain } from './lib/isMain.mjs'
import { initCliLang } from './lib/lang.mjs'
import { agentHealth, updateStateDir } from './nyan.mjs'

function cannot() {
  return t('この PC では使えません（systemd 254 以上と、そのユーザー用の常駐が要ります）', 'not usable on this PC (it needs systemd 254 or later with a user manager)')
}

/** ★ What to say. ⚠️ Pure. `running`: the running agent offers it (`undefined` = the agent does not answer) */
export function report({ enabled, why, running }) {
  const name = t('スマホから新しいセッションを始める', 'Starting new sessions from the phone')
  if (!enabled) {
    if (running) return { code: 1, text: t(`✗ ${name}: 設定はオフにしましたが、動いている agent はまだ受け付けます。nyan update で新しくするか、agent を起動し直してください`, `✗ ${name}: off in the settings, but the running agent still accepts it. Run nyan update, or restart the agent`) }
    // ⚠️ No answer is not "off": it may be stopped, or busy and still accepting (codex review)
    if (running === undefined) return { code: 1, text: t(`⚠️ ${name}: 設定はオフですが、agent から答えが無いので、効いているか確かめられません（止まっているなら、次に起動したときもオフです。様子は nyan status）`, `⚠️ ${name}: off in the settings, but the agent does not answer, so this cannot be confirmed (if it is stopped, it will be off when it starts, too; see nyan status)`) }
    return { code: 0, text: t(`✔ ${name}: オフ`, `✔ ${name}: off`) }
  }
  if (running) return { code: 0, text: t(`✔ ${name}: オン（オフにする: nyan new-session off）`, `✔ ${name}: on (turn it off: nyan new-session off)`) }
  // ⚠️ Only the platform is the same for both: "no claude" seen from this shell says nothing about the agent
  if (why === 'platform') return { code: 1, text: t(`⚠️ ${name}: 設定はオンですが、${cannot()}`, `⚠️ ${name}: on in the settings, but ${cannot()}`) }
  if (running === undefined) return { code: 1, text: t(`⚠️ ${name}: 設定はオンですが、agent が応答していません（様子は nyan status）`, `⚠️ ${name}: on in the settings, but the agent does not answer (see nyan status)`) }
  return { code: 1, text: t(`⚠️ ${name}: 設定はオンですが、動いている agent が受け付けません。agent が古いか（nyan update で新しくなります）、agent から claude が見つかりません（nyan logs の「claude=」の行で分かります）`, `⚠️ ${name}: on in the settings, but the running agent does not accept it. Either it is old (nyan update), or it cannot find claude (see the claude= line in nyan logs)`) }
}

/**
 * The line of `nyan status`. ⚠️ Pure. `config`: `inspectConfig().kind` / `running`: as in `report`.
 * ⚠️⚠️ Whether it can be used is the running agent's answer: this shell's PATH is not the service's, so asking here said "can be
 *    started" where the agent sees no claude, and the other way round (review by agy)
 */
export function statusText({ config, enabled, why, running }) {
  const label = t('新しいセッション: ', 'New session: ')
  if (running) return label + t('スマホから始められます（オフにする: nyan new-session off）', 'can be started from the phone (turn it off: nyan new-session off)')
  if (config === 'unusable') return label + t('config.json が使えないので、始められません', 'cannot be started: config.json cannot be used')
  if (config === 'missing') return label + t('agent がまだ一度も起動していません', 'the agent has not been started yet')
  if (!enabled) return label + t('設定はオフ（オンにする: nyan new-session on）', 'off in the settings (turn it on: nyan new-session on)')
  if (why === 'platform') return label + cannot()
  if (running === undefined) return label + t('設定はオン（agent が答えないので、使えるかは確かめられません）', 'on in the settings (the agent does not answer, so whether it can be used is not known)')
  return label + t('設定はオンですが、動いている agent は受け付けません（詳しく: nyan new-session）', 'on in the settings, but the running agent does not accept it (details: nyan new-session)')
}

const ask = (timeoutMs) => agentHealth(stateDir(), timeoutMs)

/** `health`: what the agent answered (`undefined` = it did not) */
async function look(health) {
  return {
    config: (await inspectConfig()).kind,
    enabled: (await startSetting()).enabled,
    why: startUnsupported(),
    running: health ? (health.features ?? []).includes('start-session') : undefined,
  }
}

/** `health`: `nyan status` has already asked */
export async function statusLine(health) {
  return statusText(await look(health))
}

export async function main(args) {
  initCliLang()
  const [cmd] = args
  if (args.length > 1 || (cmd !== undefined && !['on', 'off', '--notice'].includes(cmd))) {
    console.error(t('使い方: nyan new-session [on|off]', 'Usage: nyan new-session [on|off]'))
    return 2
  }
  // ★ After an install or an update: said only when the running agent offers it (it may still be starting: a few seconds)
  if (cmd === '--notice') {
    for (let i = 0; i < 5; i++) {
      const now = await look(await ask(3000))
      if (now.running) console.log(`★ ${statusText(now)}`)
      if (now.running !== undefined || !now.enabled || now.why === 'platform') break
      await new Promise((r) => setTimeout(r, 1000))
    }
    return 0
  }
  // ⚠️ The state directory the service uses, as `nyan update` reads it: another one would change nothing, silently
  const sd = await updateStateDir(process.env, homedir())
  if (sd.problem) {
    console.error(t(`✗ agent の状態ディレクトリが分かりません（${sd.problem}）。何も変えていません。`, `✗ Cannot tell the agent's state directory (${sd.problem}). Nothing was changed.`))
    return 2
  }
  process.env.NYAN_REMOTE_STATE_DIR = sd.dir
  // ⚠️ A failure to write (a full disk, permissions) is said the same way, never as success
  const usable = (await inspectConfig()).kind === 'ok' && (!cmd || (await saveStartEnabled(cmd === 'on').catch(() => false)))
  if (!usable) {
    console.error(t(`✗ ${stateDir()}/config.json を使えません（無い・壊れている・書き込めない のどれかです）。何も変えていません。ログ: nyan logs`, `✗ Cannot use ${stateDir()}/config.json (missing, broken, or not writable). Nothing was changed. Logs: nyan logs`))
    return 1
  }
  const { code, text } = report(await look(await ask(10_000)))
  console.log(text)
  return code
}

if (isMain(process.argv[1], import.meta.url)) process.exit(await main(process.argv.slice(2)))
