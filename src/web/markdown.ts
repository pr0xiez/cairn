import { Marked, type Tokens } from 'marked'

const escapeHtml = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

function safeUrl(href: string | null | undefined): string | null {
  if (!href) return null
  const h = href.trim()
  if (/^(https?:|mailto:|#|\/|\.\/|\.\.\/)/i.test(h)) return h
  if (/^[a-z0-9._~-]/i.test(h) && !/^[a-z][a-z0-9+.-]*:/i.test(h)) return h // relative path
  return null
}

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    html(token: Tokens.HTML | Tokens.Tag) {
      // Raw HTML in markdown is escaped, never rendered.
      return escapeHtml(token.text)
    },
    link(token: Tokens.Link) {
      const href = safeUrl(token.href)
      const text = this.parser.parseInline(token.tokens)
      if (!href) return text
      const title = token.title ? ` title="${escapeHtml(token.title)}"` : ''
      const ext = /^https?:/i.test(href) ? ' rel="nofollow noopener"' : ''
      return `<a href="${escapeHtml(href)}"${title}${ext}>${text}</a>`
    },
    image(token: Tokens.Image) {
      const href = safeUrl(token.href)
      if (!href) return escapeHtml(token.text)
      const title = token.title ? ` title="${escapeHtml(token.title)}"` : ''
      return `<img src="${escapeHtml(href)}" alt="${escapeHtml(token.text)}"${title} loading="lazy">`
    },
    heading(token: Tokens.Heading) {
      const text = this.parser.parseInline(token.tokens)
      const id = token.text
        .toLowerCase()
        .replace(/[^\w\s-]/g, '')
        .trim()
        .replace(/\s+/g, '-')
      return `<h${token.depth} id="${escapeHtml(id)}">${text}</h${token.depth}>\n`
    },
  },
})

/** Render markdown to HTML with raw HTML escaped and unsafe URLs dropped. */
export function renderMarkdown(src: string, opts: { baseHref?: string } = {}): string {
  let out = marked.parse(src, { async: false }) as string
  if (opts.baseHref) {
    // Rewrite relative links/images so README links resolve inside the repo.
    out = out.replace(
      /(href|src)="(?!https?:|mailto:|#|\/)([^"]+)"/g,
      (_m, attr, url) => `${attr}="${opts.baseHref}${url}"`,
    )
  }
  return out
}
