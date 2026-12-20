// What a folded nyan-team notice shows on the phone (2026-12-20 / docs/TEAM.md §14). Pure, so Node can test it.

const MARK = '[nyan-team] '

/**
 * The heading of each notice in the message, and whether anything is hidden behind them.
 * ★ A Codex or agy lead gets several notices in one turn ⇒ every heading is listed: the second one may be an approval.
 * ★ News from another PC arrives fenced as that PC's word: the heading on its first line is the news, so it is listed too
 *   (after this PC's line that says whose word it is / codex review).
 * ⚠️ A member's own words are skipped (`<<<DATA-… … DATA-…>>>`): a member that writes `[nyan-team] …` adds no heading.
 */
export function noticeHeadings(text: string): { headings: string[]; more: number } {
  const headings: string[] = []
  let more = 0
  let fence: string | undefined
  let news = false
  for (const line of text.split('\n')) {
    if ((fence === undefined || news) && line.startsWith(MARK)) {
      news = false
      headings.push(line.slice(MARK.length))
      continue
    }
    news = false
    if (line.trim()) more++
    if (fence !== undefined) {
      if (line === `${fence}>>>`) fence = undefined
    } else {
      const open = /^<<<(DATA-[0-9a-f]+) (.*)$/.exec(line)
      fence = open?.[1]
      news = open !== null && /^news from |からの知らせ（/.test(open[2]!)
    }
  }
  return { headings, more }
}
