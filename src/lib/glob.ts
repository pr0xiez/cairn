/**
 * GitHub-Actions-style filter globs: `*` (no slash), `**` (anything), `?`, `+`,
 * character classes, and `!` negation applied in order.
 */
export function globToRegExp(pattern: string): RegExp {
  let re = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        re += '.*'
        i++
        if (pattern[i + 1] === '/') i++
      } else {
        re += '[^/]*'
      }
    } else if (ch === '?') re += '[^/]'
    else if (ch === '+') re += '[^/]+'
    else if (ch === '[') {
      const end = pattern.indexOf(']', i)
      if (end === -1) re += '\\['
      else {
        re += pattern.slice(i, end + 1)
        i = end
      }
    } else if ('\\.^$|(){}'.includes(ch)) re += `\\${ch}`
    else re += ch
  }
  return new RegExp(`${re}$`)
}

/** Returns true when `value` is selected by the ordered list of patterns. */
export function matchesFilters(patterns: string[] | undefined, value: string): boolean {
  if (!patterns || patterns.length === 0) return true
  let matched = false
  let sawPositive = false
  for (const raw of patterns) {
    const negate = raw.startsWith('!')
    const pat = negate ? raw.slice(1) : raw
    if (!negate) sawPositive = true
    if (globToRegExp(pat).test(value)) matched = !negate
  }
  // A list of only negations means "everything except".
  if (!sawPositive) return matched || !patterns.some((p) => globToRegExp(p.slice(1)).test(value))
  return matched
}
