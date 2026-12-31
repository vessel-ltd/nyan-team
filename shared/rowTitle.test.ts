import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setLang } from './i18n.ts'
import { rowTitle } from './types.ts'

test('★ rowTitle: the title as is, and "nothing sent yet" only for a session marked so (both languages)', () => {
  setLang('ja')
  assert.equal(rowTitle({ title: 'random' }), 'random')
  assert.equal(rowTitle({ title: 'random', unsent: true }), 'random（未送信）')
  setLang('en')
  assert.equal(rowTitle({ title: 'random', unsent: true }), 'random (empty)')
})
