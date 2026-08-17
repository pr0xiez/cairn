import { describe, expect, it } from 'vitest'
import { RateLimiter } from './ratelimit.ts'

describe('RateLimiter', () => {
  it('limits within the window and forgets afterwards', () => {
    const rl = new RateLimiter(3, 1000)
    expect(rl.hit('k', 0)).toBe(false)
    expect(rl.hit('k', 10)).toBe(false)
    expect(rl.hit('k', 20)).toBe(false)
    expect(rl.hit('k', 30)).toBe(true)
    expect(rl.hit('k', 2000)).toBe(false)
    rl.reset('k')
    expect(rl.hit('k', 2001)).toBe(false)
  })
})
