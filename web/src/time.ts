// All time display goes through here.
//
// ⚠️ Slicing an ISO string with slice(11,16) shows UTC as-is (we actually shipped that bug).
//    Format with the device's time zone and locale, so the locale argument is [] (device default).

import { currentLang } from '../../shared/i18n.ts'

export function hhmm(iso?: string): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

export function hhmmss(iso?: string): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  return new Date(t).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

/** ★ Time with date (for things that cross days, e.g. a deadline 24h ahead / 2026-09-24) */
export function mdhhmm(iso?: string): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  return new Date(t).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

// ★ Built once per language (⚠️ do not decide the language at module top level = frozen to the startup language)
const rtfs = new Map<string, Intl.RelativeTimeFormat>()
function rtfFor(lang: string): Intl.RelativeTimeFormat {
  let f = rtfs.get(lang)
  if (!f) {
    f = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' })
    rtfs.set(lang, f)
  }
  return f
}

/**
 * "3 minutes ago". ⚠️ Only for things that have happened: never says "in 20 seconds" (2026-12-31). The list's clock moves every
 *   30 seconds and the PC's may be ahead of the phone's, so something new looked like the future.
 */
export function relativeTime(iso: string, now = Date.now()): string {
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return '—'
  const rtf = rtfFor(currentLang())
  const sec = Math.min(0, Math.round((at - now) / 1000))
  const abs = Math.abs(sec)
  if (abs < 60) return rtf.format(sec, 'second')
  if (abs < 3600) return rtf.format(Math.round(sec / 60), 'minute')
  if (abs < 86400) return rtf.format(Math.round(sec / 3600), 'hour')
  return rtf.format(Math.round(sec / 86400), 'day')
}
