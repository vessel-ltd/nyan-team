// ★ Text pasted into Claude Code, as its transcript keeps it (2.1.34x+, measured 2026-12-20 on 2.1.353).
//
// A paste of more than 800 characters or more than three lines is written wrapped, in the user's own record:
//
//   "\n\n<pasted_content id=\"ab12\">\n" + the text + "\n</pasted_content id=\"ab12\">\n"
//
// (the closing tag repeats the id; text typed before or after stays outside). Long sends from the phone are typed as a
// paste, so their record was no longer the text sent: the thread showed the tags, and the send stayed at "Can't confirm
// it arrived" (the phone matches the record with what it sent / web `pending.ts`).

const OPEN = /<pasted_content id="([0-9a-f]{1,16})">\n/g
/** (its own line: the line break before it is the wrapper's) */
const CLOSE = /\n<\/pasted_content id="([0-9a-f]{1,16})">(?=\n|$)/g

/**
 * The user's text without the wrappers Claude Code puts around pasted parts.
 * ⚠️ Only a whole pair with the same id: a text that merely mentions the tag stays as it is. The blank lines taken with the
 *   tags are the ones Claude Code puts around them.
 * ⚠️ Each tag is looked at once: one regexp for the pair rescanned the rest of the text from every tag left open (1.7 s for
 *   864 KB of them, in the agent's only thread / codex review).
 */
export function unwrapPasted(text: string): string {
  if (!text.includes('<pasted_content id="')) return text
  /** where each id is closed, in order */
  const closes = new Map<string, { at: number; end: number }[]>()
  for (const m of text.matchAll(CLOSE)) {
    const list = closes.get(m[1]!)
    const c = { at: m.index, end: m.index + m[0].length }
    if (list) list.push(c)
    else closes.set(m[1]!, [c])
  }
  /** the first of them not passed yet */
  const next = new Map<string, number>()
  let out = ''
  let from = 0
  for (const m of text.matchAll(OPEN)) {
    // (inside the part just unwrapped: the pasted text's own words)
    if (m.index < from) continue
    const list = closes.get(m[1]!)
    if (!list) continue
    const body = m.index + m[0].length
    let k = next.get(m[1]!) ?? 0
    while (k < list.length && list[k]!.at < body) k++
    next.set(m[1]!, k)
    const close = list[k]
    if (!close) continue
    const before = text.slice(from, m.index)
    out += (before.endsWith('\n\n') ? before.slice(0, -2) : before) + text.slice(body, close.at)
    from = close.end + (text[close.end] === '\n' ? 1 : 0)
  }
  return out + text.slice(from)
}
