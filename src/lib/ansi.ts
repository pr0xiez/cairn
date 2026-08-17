const COLORS: Record<number, string> = {
  30: '#000',
  31: '#cd3131',
  32: '#0dbc79',
  33: '#e5e510',
  34: '#2472c8',
  35: '#bc3fbc',
  36: '#11a8cd',
  37: '#e5e5e5',
  90: '#666',
  91: '#f14c4c',
  92: '#23d18b',
  93: '#f5f543',
  94: '#3b8eea',
  95: '#d670d6',
  96: '#29b8db',
  97: '#fff',
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** Minimal ANSI SGR → HTML converter (16 colours, bold, dim, underline). Escapes HTML. */
export function ansiToHtml(input: string): string {
  let out = ''
  let open = false
  const re = /\x1b\[([0-9;]*)m/g
  let last = 0
  let m: RegExpExecArray | null
  const closeSpan = () => {
    if (open) {
      out += '</span>'
      open = false
    }
  }
  while ((m = re.exec(input)) !== null) {
    out += escapeHtml(input.slice(last, m.index))
    last = m.index + m[0].length
    const codes = (m[1] || '0').split(';').map((c) => Number.parseInt(c || '0', 10))
    const styles: string[] = []
    for (const code of codes) {
      if (code === 0) closeSpan()
      else if (code === 1) styles.push('font-weight:bold')
      else if (code === 2) styles.push('opacity:.7')
      else if (code === 3) styles.push('font-style:italic')
      else if (code === 4) styles.push('text-decoration:underline')
      else if (COLORS[code]) styles.push(`color:${COLORS[code]}`)
      else if (code >= 40 && code <= 47 && COLORS[code - 10])
        styles.push(`background:${COLORS[code - 10]}`)
    }
    if (styles.length) {
      closeSpan()
      out += `<span style="${styles.join(';')}">`
      open = true
    }
  }
  out += escapeHtml(input.slice(last))
  closeSpan()
  // Strip any other control sequences (cursor moves, etc.)
  return out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
}

export function stripAnsi(input: string): string {
  return input.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
}
