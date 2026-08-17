import { describe, expect, it } from 'vitest'
import { ansiToHtml, stripAnsi } from './ansi.ts'

describe('ansi', () => {
  it('converts colours and escapes html', () => {
    const out = ansiToHtml('\x1b[32mok\x1b[0m <b>')
    expect(out).toContain('<span style="color:#0dbc79">ok</span>')
    expect(out).toContain('&lt;b&gt;')
  })
  it('strips sequences', () => {
    expect(stripAnsi('\x1b[1mbold\x1b[0m')).toBe('bold')
  })
})
