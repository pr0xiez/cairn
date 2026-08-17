import { describe, expect, it } from 'vitest'
import { renderMarkdown } from './markdown.ts'

describe('renderMarkdown', () => {
  it('renders gfm and escapes raw html', () => {
    const out = renderMarkdown(
      '# Hi\n\n<script>alert(1)</script>\n\n- [x] done\n\n| a | b |\n|---|---|\n| 1 | 2 |',
    )
    expect(out).toContain('<h1 id="hi">Hi</h1>')
    expect(out).not.toContain('<script>')
    expect(out).toContain('&lt;script&gt;')
    expect(out).toContain('<table>')
  })
  it('drops javascript: urls and keeps http', () => {
    const out = renderMarkdown(
      '[a](javascript:alert(1)) [b](https://example.com) ![i](data:image/png;base64,xx)',
    )
    expect(out).not.toContain('javascript:')
    expect(out).toContain('href="https://example.com"')
    expect(out).not.toContain('data:image')
  })
  it('rewrites relative links with baseHref', () => {
    const out = renderMarkdown('[doc](docs/x.md) ![img](img.png)', { baseHref: '/o/r/blob/main/' })
    expect(out).toContain('href="/o/r/blob/main/docs/x.md"')
    expect(out).toContain('src="/o/r/blob/main/img.png"')
  })
})
