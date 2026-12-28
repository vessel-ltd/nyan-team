import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { endsThisSignIn, linkHost, looksLikeCallback } from './signInLink.ts'

test('★ the button opens only for the address of the page that did not open', () => {
  assert.equal(looksLikeCallback(' http://localhost:5123/callback?code=a&state=b\n'), true)
  for (const x of ['', 'localhost:5123/callback?code=a', 'https://example.com/callback?code=a', 'http://localhost/callback?code=a', 'http://localhost:5123/callback']) {
    assert.equal(looksLikeCallback(x), false, x)
  }
  assert.equal(linkHost('https://mcp.example.com/authorize?x=1'), 'mcp.example.com')
  assert.equal(linkHost('nope'), '')
})

test('★★★ an address of another sign-in is not sent (it carries a code, and may be of another PC)', () => {
  const link = 'https://mcp.example.com/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A5123%2Fcallback&state=b%2Bc'
  assert.equal(endsThisSignIn(link, ' http://localhost:5123/callback?code=a&state=b%2Bc\n'), true)
  for (const x of ['http://localhost:5124/callback?code=a&state=b%2Bc', 'http://localhost:5123/callback?code=a&state=x', 'http://localhost:5123/callback?code=a', 'nope']) {
    assert.equal(endsThisSignIn(link, x), false, x)
  }
  const src = readFileSync(new URL('./SignInLinks.tsx', import.meta.url), 'utf8')
  assert.match(src, /if \(!endsThisSignIn\(item\.url, url\)\) \{[^}]*return\n    \}\n    setBusy\(true\)/)
})

test('★★ the card: the link goes through safeHref, its host is shown, and the pasted address is not saved', () => {
  const src = readFileSync(new URL('./SignInLinks.tsx', import.meta.url), 'utf8')
  assert.match(src, /const href = safeHref\(item\.url\)/)
  assert.match(src, /href=\{href\} target="_blank" rel="noopener noreferrer"/)
  assert.match(src, /\{linkHost\(item\.url\)\}/)
  assert.doesNotMatch(src, /Storage|indexedDB/)
})
