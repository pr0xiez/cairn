/** Tiny in-memory sliding-window limiter (per process). Good enough for login brute-force protection. */
export class RateLimiter {
  private hits = new Map<string, number[]>()
  private max: number
  private windowMs: number
  constructor(max: number, windowMs: number) {
    this.max = max
    this.windowMs = windowMs
  }

  /** Returns true when the key is over its limit. Records the attempt. */
  hit(key: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs
    const list = (this.hits.get(key) ?? []).filter((t) => t > cutoff)
    list.push(now)
    this.hits.set(key, list)
    if (this.hits.size > 10_000) this.sweep(now)
    return list.length > this.max
  }

  reset(key: string): void {
    this.hits.delete(key)
  }

  private sweep(now: number): void {
    const cutoff = now - this.windowMs
    for (const [k, list] of this.hits) {
      const kept = list.filter((t) => t > cutoff)
      if (kept.length === 0) this.hits.delete(k)
      else this.hits.set(k, kept)
    }
  }
}
