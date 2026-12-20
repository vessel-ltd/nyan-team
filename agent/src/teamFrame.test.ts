import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agyEntries } from './agy/log.ts'
import { itemEntries } from './codex/history.ts'
import { teamMessageKind } from './teamFrame.ts'

const NOTICE = '[nyan-team] m1 (agy, team 842ba130) finished its turn\nbody'
const ORDERS = [
  '[nyan-team] Instruction from the team lead (18705195):\ndo it',
  '[nyan-team] Instruction from the team lead (codex-533a6185508cfb1b-01a2346e…7414e4 #e24c7731):\ndo it',
  '[nyan-team] リーダー（18705195）からの指示:\nやって',
]

test('★★ which way a nyan-team message went is read from its first line', () => {
  assert.equal(teamMessageKind(NOTICE), 'notice')
  for (const o of ORDERS) assert.equal(teamMessageKind(o), 'instruction', o)
  // ⚠️ Only the first line: a report quoting an instruction is still a report
  assert.equal(teamMessageKind(`${NOTICE}\n${ORDERS[0]}`), 'notice')
  assert.equal(teamMessageKind(`please read: ${NOTICE}`), undefined)
  assert.equal(teamMessageKind('[nyan-team]x'), undefined)
})

test('★★ a Codex and an agy thread mark nyan-team messages (they keep no sender); the human\'s own stay unmarked', () => {
  const codex = (text: string) => itemEntries({ id: 'i', type: 'userMessage', raw: { content: [{ type: 'text', text }] } } as never)[0]
  const agy = (text: string) =>
    agyEntries({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` } as never)[0]
  for (const entryOf of [codex, agy]) {
    const team = (s: string) => {
      const e = entryOf(s)
      assert.ok(e?.kind === 'user')
      assert.equal(e.text, s, 'the text itself stays whole')
      assert.equal(e.via, undefined, '⚠️ the pending bubble matches on this')
      return e.team
    }
    assert.equal(team(NOTICE), 'notice')
    assert.equal(team(ORDERS[0]!), 'instruction')
    assert.equal(team('hello'), undefined)
  }
})
