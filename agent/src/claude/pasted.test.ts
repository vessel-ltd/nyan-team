import assert from 'node:assert/strict'
import { test } from 'node:test'
import { unwrapPasted } from './pasted.ts'
import { toEntries } from './log.ts'
import { extractUserText } from './transcript.ts'
import { textFit } from '../../../web/src/ui/pending.ts'

const wrap = (body: string, id = '0fa3'): string => `\n\n<pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">\n`
const body = `line one\n\n\`\`\`ts\nconst x = '<b>'\n\`\`\`\n${'あ'.repeat(900)}\nlast`

test('★★ a pasted text is the text itself: the wrapper Claude Code writes around it goes (measured 2.1.353)', () => {
  assert.equal(unwrapPasted(wrap(body)), body)
  // text typed before and after stays, with its own blank lines
  assert.equal(unwrapPasted(`before${wrap(body)}`), `before${body}`)
  assert.equal(unwrapPasted(`x\n\n${wrap(body)}\n\ny`), `x\n\n${body}\n\ny`)
  // no blank lines before it; two of them; one right after the other
  assert.equal(unwrapPasted(wrap(body).trim()), body)
  assert.equal(unwrapPasted(`a${wrap('one', 'aaaa')}b${wrap('two', 'bbbb')}`), 'aonebtwo')
  // the body may hold the tag of another id, or an opening one alone
  const quoting = 'see <pasted_content id="1234">\ninner\n</pasted_content id="1234">\nend'
  assert.equal(unwrapPasted(wrap(quoting)), quoting)
  // an empty one; the same id twice (the first close ends it); a tag left open before a whole pair
  assert.equal(unwrapPasted('a\n\n<pasted_content id="aa">\n\n</pasted_content id="aa">\nb'), 'ab')
  assert.equal(unwrapPasted(`${wrap('one', 'aa')}${wrap('two', 'aa')}`), 'onetwo')
  assert.equal(unwrapPasted(`<pasted_content id="bb">\nopen${wrap('two', 'aa')}`), '<pasted_content id="bb">\nopentwo')
  // ⚠️ not a whole pair: left as it is
  for (const s of ['no tag', '<pasted_content id="0fa3">\nnever closed', 'a </pasted_content id="0fa3">', '<pasted_content id="0fa3">\nx\n</pasted_content id="ffff">\n']) assert.equal(unwrapPasted(s), s)
})

test('★★ a long send from the phone is recognized in the transcript (it stayed at "Can\'t confirm it arrived")', () => {
  const shapes: Record<string, unknown>[] = [
    { type: 'user', message: { role: 'user', content: wrap(body) }, origin: { kind: 'human' } },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: wrap(body) }] }, origin: { kind: 'human' } },
    { type: 'attachment', attachment: { type: 'queued_command', prompt: wrap(body), origin: { kind: 'human' } } },
  ]
  for (const rec of shapes) {
    const [e] = toEntries(rec)
    assert.ok(e && e.kind === 'user')
    assert.equal(e.text, body)
    assert.equal(textFit('keys', body, e.text, e), 'exact')
  }
  // also one longer than the log shows whole (its length and digest are of the text sent)
  const long = 'z'.repeat(60_000)
  const [e] = toEntries({ type: 'user', message: { content: wrap(long) } })
  assert.ok(e && e.kind === 'user')
  assert.equal(textFit('keys', long, e.text, e), 'exact')
})

test('★ a pasted first prompt can be the title', () => {
  assert.equal(extractUserText({ type: 'user', message: { content: wrap('Fix the login page\nmore') } }), 'Fix the login page\nmore')
  // with another text block after it (agy review)
  assert.equal(extractUserText({ type: 'user', message: { content: [{ type: 'text', text: wrap('Fix it') }, { type: 'text', text: 'and the rest' }] } }), 'Fix it and the rest')
  assert.equal(extractUserText({ type: 'user', message: { content: wrap('<system-reminder>x</system-reminder>') } }), undefined)
})

test('★ tags left open cost one look each, not a rescan of the rest (codex review: 1.7 s for 864 KB)', () => {
  const open = (n: number, id: (i: number) => string): string => Array.from({ length: n }, (_, i) => `<pasted_content id="${id(i)}">\n`).join('')
  for (const s of [open(40_000, () => 'aa'), open(40_000, (i) => i.toString(16)), `${open(40_000, () => 'aa')}${'\n</pasted_content id="bb">'.repeat(40_000)}`, `${'\n</pasted_content id="aa">'.repeat(40_000)}\n${open(40_000, () => 'aa')}`]) {
    const at = performance.now()
    assert.equal(unwrapPasted(s), s)
    assert.ok(performance.now() - at < 500, `${Math.round(performance.now() - at)} ms`)
  }
})
