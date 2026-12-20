import { describe, expect, it } from 'vitest'
import { safeNext } from '../scaffold/postLogin.ts'

/**
 * `next` decides where the browser goes after a sign-in, and it arrives on the
 * URL. Anything that is not a same-origin path is an open redirect: the OAuth
 * consent flow is exactly the moment a user is most willing to believe a page
 * that looks like this app.
 */
describe('safeNext', () => {
  it('keeps a same-origin path', () => {
    expect(safeNext('/oauth/authorize/resume?request=abc')).toBe('/oauth/authorize/resume?request=abc')
    expect(safeNext('/settings')).toBe('/settings')
  })

  it('rejects an absolute URL', () => {
    expect(safeNext('https://evil.example.com/steal')).toBeNull()
    expect(safeNext('http://evil.example.com')).toBeNull()
  })

  it('rejects a protocol-relative URL, which a browser follows off-origin', () => {
    expect(safeNext('//evil.example.com/steal')).toBeNull()
  })

  it('rejects a leading backslash pair, which browsers read as an authority', () => {
    expect(safeNext('\\\\evil.example.com')).toBeNull()
  })

  it('returns the resolved destination, not the raw string', () => {
    // Dot segments are normalised by resolution.
    expect(safeNext('/a/../settings')).toBe('/settings')
    // Encoded separators stay encoded: a same-origin path, not a redirect.
    expect(safeNext('/%2f%2fevil.example.com')).toBe('/%2f%2fevil.example.com')
  })

  it('rejects a backslash the resolver reads as an authority separator', () => {
    // Whether `/\host` is a path or an authority depends on the parser; the
    // helper only ever navigates when the parser in use resolves the value
    // to this origin, and this environment's parser resolves it off-origin.
    expect(safeNext('/\\evil.example.com')).toBeNull()
  })

  it('rejects what URL normalisation smuggles past a string check', () => {
    // Browsers strip tabs and newlines before parsing, turning each of
    // these into a protocol-relative URL.
    expect(safeNext('/\t//evil.example.com')).toBeNull()
    expect(safeNext('/\n//evil.example.com')).toBeNull()
    expect(safeNext('///evil.example.com')).toBeNull()
  })

  it('keeps the query and hash of a supported destination', () => {
    expect(safeNext('/#annual-summary')).toBe('/#annual-summary')
    expect(safeNext('/settings?next=https://evil.example.com')).toBe('/settings?next=https://evil.example.com')
  })

  it('rejects anything missing or empty', () => {
    expect(safeNext(null)).toBeNull()
    expect(safeNext(undefined)).toBeNull()
    expect(safeNext('')).toBeNull()
    expect(safeNext('settings')).toBeNull()
  })
})
