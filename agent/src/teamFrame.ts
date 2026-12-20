// The words that mark nyan-team's own messages (docs/TEAM.md §14), in a file of their own: the log readers of the three
// tools and `teamHooks.ts` share them without importing each other.

/** The sender name a Claude session sees on our messages (`origin.from`) */
export const TEAM_SENDER = 'nyan-team'

/** ★ What starts everything nyan-team writes into a session: the safety net knows its prompt by it too (docs/TEAM.md §9.2) */
export const TEAM_FRAME_MARK = '[nyan-team] '

/** The first line of an instruction the lead sent (`sendToMember` writes it, in either language) */
const INSTRUCTION = /^\[nyan-team\] (?:リーダー（[^\n]*）からの指示:|Instruction from the team lead \([^\n]*\):)(?:\n|$)/

/**
 * ★ Is this message nyan-team's, and which way did it go? For the phone's screen only (what an AI reads does not change).
 * ⚠️ Judged by its first line. A Codex or agy thread keeps no sender, so a report the human pasted there reads as
 *    nyan's as well. It is a label and a fold, never a permission: the text stays whole, one tap away.
 */
export function teamMessageKind(text: string): 'notice' | 'instruction' | undefined {
  if (!text.startsWith(TEAM_FRAME_MARK)) return undefined
  return INSTRUCTION.test(text) ? 'instruction' : 'notice'
}

/** `team` for a log entry (spread into it; nothing when the message is not nyan-team's) */
export function teamMark(text: string): { team?: 'notice' | 'instruction' } {
  const team = teamMessageKind(text)
  return team ? { team } : {}
}
