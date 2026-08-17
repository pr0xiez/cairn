export function timeAgo(date: Date | string | null | undefined, now = new Date()): string {
  if (!date) return ''
  const d = typeof date === 'string' ? new Date(date) : date
  const diff = Math.max(0, (now.getTime() - d.getTime()) / 1000)
  if (diff < 45) return 'just now'
  const units: [number, string][] = [
    [60, 'minute'],
    [3600, 'hour'],
    [86400, 'day'],
    [86400 * 30, 'month'],
    [86400 * 365, 'year'],
  ]
  let prevSize = 60
  let unit = 'minute'
  for (const [size, name] of units) {
    if (diff < size) break
    prevSize = size
    unit = name
  }
  const n = Math.floor(diff / prevSize)
  if (diff < 60) return `${Math.max(1, Math.floor(diff))} seconds ago`
  return `${n} ${unit}${n === 1 ? '' : 's'} ago`
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

export function isoDate(d: Date | string | null | undefined): string {
  if (!d) return ''
  return (typeof d === 'string' ? new Date(d) : d).toISOString()
}

export function shortDate(d: Date | string | null | undefined): string {
  if (!d) return ''
  const date = typeof d === 'string' ? new Date(d) : d
  return date.toISOString().slice(0, 10)
}
