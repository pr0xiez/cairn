import { describe, expect, it } from 'vitest'
import { globToRegExp, matchesFilters } from './glob.ts'

describe('glob filters', () => {
  it('matches GitHub-style branch patterns', () => {
    expect(globToRegExp('main').test('main')).toBe(true)
    expect(globToRegExp('release/*').test('release/1.0')).toBe(true)
    expect(globToRegExp('release/*').test('release/1.0/hotfix')).toBe(false)
    expect(globToRegExp('release/**').test('release/1.0/hotfix')).toBe(true)
    expect(globToRegExp('feature/?').test('feature/a')).toBe(true)
    expect(globToRegExp('v1.*').test('v1x0')).toBe(false)
    expect(globToRegExp('**').test('anything/at/all')).toBe(true)
  })
  it('applies negations in order', () => {
    expect(matchesFilters(['*', '!main'], 'main')).toBe(false)
    expect(matchesFilters(['*', '!main'], 'dev')).toBe(true)
    expect(matchesFilters(['!wip/**'], 'wip/x')).toBe(false)
    expect(matchesFilters(['!wip/**'], 'main')).toBe(true)
    expect(matchesFilters(undefined, 'anything')).toBe(true)
    expect(matchesFilters([], 'anything')).toBe(true)
  })
})
