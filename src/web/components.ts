import { html, raw } from 'hono/html'
import type { HtmlEscapedString } from 'hono/utils/html'
import type { DiffFile } from '../git/diff.ts'
import { ansiToHtml } from '../lib/ansi.ts'
import { formatDuration, isoDate, timeAgo } from '../lib/time.ts'
import type {
  Conclusion,
  JobRow,
  JobStatus,
  LabelRow,
  RunStatus,
  WorkflowRunRow,
} from '../services/types.ts'

export type Html = HtmlEscapedString | Promise<HtmlEscapedString>

export function avatar(name: string | null | undefined, size: '' | 'lg' | 'xl' = ''): Html {
  const n = name || '?'
  const hue = [...n].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7)
  return html`<span class="avatar ${size}" style="background:hsl(${hue},55%,45%)" title="${n}">${n.slice(0, 1).toUpperCase()}</span>`
}

export function userLink(name: string | null | undefined): Html {
  if (!name) return html`<span class="muted">ghost</span>`
  return html`<a href="/${name}"><strong>${name}</strong></a>`
}

export function time(d: Date | string | null | undefined, opts: { static?: boolean } = {}): Html {
  if (!d) return html``
  const iso = isoDate(d)
  return html`<time datetime="${iso}" title="${iso}"${opts.static ? raw(' data-static="1"') : ''}>${timeAgo(d)}</time>`
}

export function shortSha(sha: string | null | undefined): string {
  return (sha ?? '').slice(0, 7)
}

export function labelChip(l: LabelRow, href?: string): Html {
  const fg = contrastColor(l.color)
  const style = `background:${l.color};color:${fg};border-color:${l.color}`
  if (href)
    return html`<a class="label-chip" style="${style}" href="${href}" title="${l.description}">${l.name}</a>`
  return html`<span class="label-chip" style="${style}" title="${l.description}">${l.name}</span>`
}

export function contrastColor(hex: string): string {
  const m = hex.replace('#', '')
  if (m.length !== 6) return '#000'
  const r = Number.parseInt(m.slice(0, 2), 16)
  const g = Number.parseInt(m.slice(2, 4), 16)
  const b = Number.parseInt(m.slice(4, 6), 16)
  return (r * 299 + g * 587 + b * 114) / 1000 > 150 ? '#000' : '#fff'
}

export function flash(f: { kind: string; message: string } | null | undefined): Html {
  if (!f) return html``
  return html`<div class="flash ${f.kind}">${f.message}</div>`
}

export function csrfField(token: string): Html {
  return html`<input type="hidden" name="_csrf" value="${token}">`
}

export function paginator(base: string, page: number, perPage: number, total: number): Html {
  const pages = Math.max(1, Math.ceil(total / perPage))
  if (pages <= 1) return html``
  const link = (p: number) => `${base}${base.includes('?') ? '&' : '?'}page=${p}`
  const items: Html[] = []
  items.push(
    page > 1
      ? html`<a href="${link(page - 1)}">Previous</a>`
      : html`<span class="disabled">Previous</span>`,
  )
  const start = Math.max(1, page - 3)
  const end = Math.min(pages, page + 3)
  for (let p = start; p <= end; p++)
    items.push(
      p === page ? html`<span class="current">${p}</span>` : html`<a href="${link(p)}">${p}</a>`,
    )
  items.push(
    page < pages
      ? html`<a href="${link(page + 1)}">Next</a>`
      : html`<span class="disabled">Next</span>`,
  )
  return html`<div class="pagination">${items}</div>`
}

export type AnyStatus = RunStatus | JobStatus | Conclusion

export function effectiveStatus(row: {
  status: RunStatus | JobStatus
  conclusion: Conclusion | null
}): AnyStatus {
  return row.status === 'completed' ? (row.conclusion ?? 'success') : row.status
}

export function statusIcon(row: {
  status: RunStatus | JobStatus
  conclusion: Conclusion | null
}): Html {
  const s = effectiveStatus(row)
  return html`<span class="status-icon ${s}" title="${statusLabel(s)}"></span>`
}

export function statusLabel(s: AnyStatus): string {
  switch (s) {
    case 'in_progress':
      return 'In progress'
    case 'timed_out':
      return 'Timed out'
    default:
      return s.charAt(0).toUpperCase() + s.slice(1)
  }
}

export function statusText(row: {
  status: RunStatus | JobStatus
  conclusion: Conclusion | null
}): Html {
  const s = effectiveStatus(row)
  return html`<span class="status-text ${s}">${statusIcon(row)} ${statusLabel(s)}</span>`
}

export function runDuration(row: {
  started_at: Date | null
  completed_at: Date | null
  created_at: Date
}): string {
  if (!row.started_at) return ''
  const end = row.completed_at ?? new Date()
  return formatDuration(end.getTime() - row.started_at.getTime())
}

export function runTitle(run: WorkflowRunRow): string {
  const p = run.payload as { title?: string; inputs?: Record<string, string> }
  if (run.event === 'pull_request' && p.title) return p.title
  if (run.event === 'workflow_dispatch') return `${run.workflow_name} (manual)`
  return run.workflow_name
}

export function eventLabel(run: WorkflowRunRow): string {
  switch (run.event) {
    case 'push':
      return 'push'
    case 'pull_request':
      return `pull request #${run.pull_number ?? ''}`
    case 'workflow_dispatch':
      return 'manual'
    default:
      return run.event
  }
}

/** Render a parsed diff. */
export function diffView(files: DiffFile[], opts: { anchorPrefix?: string } = {}): Html {
  if (files.length === 0) return html`<div class="empty">No changes</div>`
  return html`${files.map((f, idx) => {
    const id = `${opts.anchorPrefix ?? 'diff'}-${idx}`
    const name = f.status === 'renamed' ? `${f.oldPath} → ${f.newPath}` : f.newPath || f.oldPath
    return html`<div class="diff-file" id="${id}">
      <div class="diff-file-header">
        ${f.status !== 'modified' ? html`<span class="status ${f.status}">${f.status}</span>` : ''}
        <a href="#${id}" class="mono">${name}</a>
        <span class="spacer"></span>
        <span class="diff-stat"><span class="add">+${f.additions}</span> <span class="del">−${f.deletions}</span></span>
      </div>
      ${
        f.isBinary
          ? html`<div class="diff-binary">Binary file not shown</div>`
          : html`<table class="diff-table"><tbody>${f.hunks.map(
              (h) =>
                html`<tr class="hunk"><td class="ln"></td><td class="ln"></td><td class="marker"></td><td>${h.header}</td></tr>${h.lines.map(
                  (l) =>
                    html`<tr class="${l.type}"><td class="ln">${l.oldNo ?? ''}</td><td class="ln">${l.newNo ?? ''}</td><td class="marker">${l.type === 'add' ? '+' : l.type === 'del' ? '−' : ''}</td><td>${l.text}</td></tr>`,
                )}`,
            )}</tbody></table>${f.truncated ? html`<div class="diff-truncated">Diff truncated — file too large to display in full</div>` : ''}`
      }
    </div>`
  })}`
}

/** Render a plain-text log into grouped, ANSI-coloured lines. */
export function logLines(text: string): Html {
  const lines = text.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const out: string[] = []
  lines.forEach((line, i) => {
    let cls = 'line'
    let body = line
    if (line.startsWith('##[group]')) {
      cls += ' group open'
      body = `▸ ${line.slice(9)}`
    } else if (line.startsWith('##[endgroup]')) return
    else if (line.startsWith('##[error]')) {
      cls += ' error'
      body = line.slice(9)
    } else if (line.startsWith('##[warning]')) {
      cls += ' warning'
      body = line.slice(11)
    }
    out.push(
      `<div class="${cls}"><span class="ln">${i + 1}</span><span class="text">${ansiToHtml(body)}</span></div>`,
    )
  })
  return raw(out.join(''))
}

export function jobStepList(job: JobRow): Html {
  const results = job.step_results ?? []
  const steps = job.definition.steps
  return html`<div class="step-list">${steps.map((s, i) => {
    const r = results.find((x) => x.index === i)
    const status =
      r?.status ??
      (job.status === 'completed' ? 'skipped' : job.status === 'in_progress' ? 'queued' : 'queued')
    const dur = r
      ? formatDuration(new Date(r.completedAt).getTime() - new Date(r.startedAt).getTime())
      : ''
    return html`<div class="step"><span class="status-icon ${status === 'queued' ? 'queued' : status}"></span><span class="name">${s.name || s.run?.split('\n')[0] || `Step ${i + 1}`}</span><span class="dur">${dur}</span></div>`
  })}</div>`
}

export function fileIcon(type: 'blob' | 'tree' | 'commit'): Html {
  if (type === 'tree')
    return raw(
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="#54aeff"><path d="M1.75 1A1.75 1.75 0 0 0 0 2.75v10.5C0 14.216.784 15 1.75 15h12.5A1.75 1.75 0 0 0 16 13.25v-8.5A1.75 1.75 0 0 0 14.25 3H7.5a.25.25 0 0 1-.2-.1l-.9-1.2C6.07 1.26 5.55 1 5 1H1.75Z"></path></svg>',
    )
  if (type === 'commit')
    return raw(
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1.75 1A1.75 1.75 0 0 0 0 2.75v10.5C0 14.216.784 15 1.75 15h12.5A1.75 1.75 0 0 0 16 13.25v-8.5A1.75 1.75 0 0 0 14.25 3H7.5a.25.25 0 0 1-.2-.1l-.9-1.2C6.07 1.26 5.55 1 5 1H1.75Z"></path></svg>',
    )
  return raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" style="color:var(--fg-muted)"><path d="M2 1.75C2 .784 2.784 0 3.75 0h6.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16h-9.5A1.75 1.75 0 0 1 2 14.25Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h9.5a.25.25 0 0 0 .25-.25V6h-2.75A1.75 1.75 0 0 1 9 4.25V1.5Zm6.75.062V4.25c0 .138.112.25.25.25h2.688l-.011-.013-2.914-2.914-.013-.011Z"></path></svg>',
  )
}

export const icons = {
  repo: raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2 2.5A2.5 2.5 0 0 1 4.5 0h8.75a.75.75 0 0 1 .75.75v12.5a.75.75 0 0 1-.75.75h-2.5a.75.75 0 0 1 0-1.5h1.75v-2h-8a1 1 0 0 0-.714 1.7.75.75 0 1 1-1.072 1.05A2.495 2.495 0 0 1 2 11.5Zm10.5-1h-8a1 1 0 0 0-1 1v6.708A2.486 2.486 0 0 1 4.5 9h8ZM5 12.25a.25.25 0 0 1 .25-.25h3.5a.25.25 0 0 1 .25.25v3.25a.25.25 0 0 1-.4.2l-1.45-1.087a.249.249 0 0 0-.3 0L5.4 15.7a.25.25 0 0 1-.4-.2Z"></path></svg>',
  ),
  issue: raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z"></path><path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Z"></path></svg>',
  ),
  pull: raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z"></path></svg>',
  ),
  play: raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Zm4.879-2.773 4.264 2.559a.25.25 0 0 1 0 .428l-4.264 2.559A.25.25 0 0 1 6 10.559V5.442a.25.25 0 0 1 .379-.215Z"></path></svg>',
  ),
  gear: raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0a8.2 8.2 0 0 1 .701.031C9.444.095 9.99.645 10.16 1.29l.288 1.107c.018.066.079.158.212.224.231.114.454.243.668.386.123.082.233.09.299.071l1.103-.303c.644-.176 1.392.021 1.82.63.27.385.506.792.704 1.218.315.675.111 1.422-.364 1.891l-.814.806c-.049.048-.098.147-.088.294.016.257.016.515 0 .772-.01.147.038.246.088.294l.814.806c.475.469.679 1.216.364 1.891a7.977 7.977 0 0 1-.704 1.217c-.428.61-1.176.807-1.82.63l-1.102-.302c-.067-.019-.177-.011-.3.071a5.909 5.909 0 0 1-.668.386c-.133.066-.194.158-.211.224l-.29 1.106c-.168.646-.715 1.196-1.458 1.26a8.006 8.006 0 0 1-1.402 0c-.743-.064-1.289-.614-1.458-1.26l-.289-1.106c-.018-.066-.079-.158-.212-.224a5.738 5.738 0 0 1-.668-.386c-.123-.082-.233-.09-.299-.071l-1.103.303c-.644.176-1.392-.021-1.82-.63a8.12 8.12 0 0 1-.704-1.218c-.315-.675-.111-1.422.363-1.891l.815-.806c.05-.048.098-.147.088-.294a6.214 6.214 0 0 1 0-.772c.01-.147-.038-.246-.088-.294l-.815-.806C.635 6.045.431 5.298.746 4.623a7.92 7.92 0 0 1 .704-1.217c.428-.61 1.176-.807 1.82-.63l1.102.302c.067.019.177.011.3-.071.214-.143.437-.272.668-.386.133-.066.194-.158.211-.224l.29-1.106C6.009.645 6.556.095 7.299.03 7.53.01 7.764 0 8 0Zm-.571 1.525c-.036.003-.108.036-.137.146l-.289 1.105c-.147.561-.549.967-.998 1.189-.173.086-.34.183-.5.29-.417.278-.97.423-1.529.27l-1.103-.303c-.109-.03-.175.016-.195.045-.22.312-.412.644-.573.99-.014.031-.021.11.059.19l.815.806c.411.406.562.957.53 1.456a4.709 4.709 0 0 0 0 .582c.032.499-.119 1.05-.53 1.456l-.815.806c-.081.08-.073.159-.059.19.162.346.353.677.573.989.02.03.085.076.195.046l1.102-.303c.56-.153 1.113-.008 1.53.27.161.107.328.204.501.29.447.222.85.629.997 1.189l.289 1.105c.029.109.101.143.137.146a6.6 6.6 0 0 0 1.142 0c.036-.003.108-.036.137-.146l.289-1.105c.147-.561.549-.967.998-1.189.173-.086.34-.183.5-.29.417-.278.97-.423 1.529-.27l1.103.303c.109.029.175-.016.195-.045.22-.313.411-.644.573-.99.014-.031.021-.11-.059-.19l-.815-.806c-.411-.406-.562-.957-.53-1.456a4.709 4.709 0 0 0 0-.582c-.032-.499.119-1.05.53-1.456l.815-.806c.081-.08.073-.159.059-.19a6.464 6.464 0 0 0-.573-.989c-.02-.03-.085-.076-.195-.046l-1.102.303c-.56.153-1.113.008-1.53-.27a4.44 4.44 0 0 0-.501-.29c-.447-.222-.85-.629-.997-1.189l-.289-1.105c-.029-.11-.101-.143-.137-.146a6.6 6.6 0 0 0-1.142 0ZM11 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM9.5 8a1.5 1.5 0 1 0-3.001.001A1.5 1.5 0 0 0 9.5 8Z"></path></svg>',
  ),
  branch: raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M9.5 3.25a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.493 2.493 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25Zm-6 0a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Zm8.25-.75a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z"></path></svg>',
  ),
  commit: raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M11.93 8.5a4.002 4.002 0 0 1-7.86 0H.75a.75.75 0 0 1 0-1.5h3.32a4.002 4.002 0 0 1 7.86 0h3.32a.75.75 0 0 1 0 1.5Zm-1.43-.75a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z"></path></svg>',
  ),
  tag: raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1 7.775V2.75C1 1.784 1.784 1 2.75 1h5.025c.464 0 .91.184 1.238.513l6.25 6.25a1.75 1.75 0 0 1 0 2.474l-5.026 5.026a1.75 1.75 0 0 1-2.474 0l-6.25-6.25A1.752 1.752 0 0 1 1 7.775Zm1.5 0c0 .066.026.13.073.177l6.25 6.25a.25.25 0 0 0 .354 0l5.025-5.025a.25.25 0 0 0 0-.354l-6.25-6.25a.25.25 0 0 0-.177-.073H2.75a.25.25 0 0 0-.25.25ZM6 5a1 1 0 1 1 0 2 1 1 0 0 1 0-2Z"></path></svg>',
  ),
  merge: raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M5.45 5.154A4.25 4.25 0 0 0 9.25 7.5h1.378a2.251 2.251 0 1 1 0 1.5H9.25A5.734 5.734 0 0 1 5 7.123v3.505a2.25 2.25 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.95-.218ZM4.25 13.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm8.5-4.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM5 3.25a.75.75 0 1 0 0 .005V3.25Z"></path></svg>',
  ),
  check: raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"></path></svg>',
  ),
  x: raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.749.749 0 0 1 1.275.326.749.749 0 0 1-.215.734L9.06 8l3.22 3.22a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L8 9.06l-3.22 3.22a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z"></path></svg>',
  ),
  lock: raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M4 4a4 4 0 0 1 8 0v2h.25c.966 0 1.75.784 1.75 1.75v5.5A1.75 1.75 0 0 1 12.25 15h-8.5A1.75 1.75 0 0 1 2 13.25v-5.5C2 6.784 2.784 6 3.75 6H4Zm8.25 3.5h-8.5a.25.25 0 0 0-.25.25v5.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25v-5.5a.25.25 0 0 0-.25-.25ZM10.5 6V4a2.5 2.5 0 1 0-5 0v2Z"></path></svg>',
  ),
  people: raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2 5.5a3.5 3.5 0 1 1 5.898 2.549 5.508 5.508 0 0 1 3.034 4.084.75.75 0 1 1-1.482.235 4 4 0 0 0-7.9 0 .75.75 0 0 1-1.482-.236A5.507 5.507 0 0 1 3.102 8.05 3.493 3.493 0 0 1 2 5.5ZM11 4a3.001 3.001 0 0 1 2.22 5.018 5.01 5.01 0 0 1 2.56 3.012.749.749 0 0 1-.885.954.752.752 0 0 1-.549-.514 3.507 3.507 0 0 0-2.522-2.372.75.75 0 0 1-.574-.73v-.352a.75.75 0 0 1 .416-.672A1.5 1.5 0 0 0 11 5.5.75.75 0 0 1 11 4Zm-5.5-.5a2 2 0 1 0-.001 3.999A2 2 0 0 0 5.5 3.5Z"></path></svg>',
  ),
  server: raw(
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1.75 1h12.5c.966 0 1.75.784 1.75 1.75v4c0 .372-.116.717-.314 1 .198.283.314.628.314 1v4a1.75 1.75 0 0 1-1.75 1.75H1.75A1.75 1.75 0 0 1 0 12.75v-4c0-.358.109-.707.314-1a1.739 1.739 0 0 1-.314-1v-4C0 1.784.784 1 1.75 1ZM1.5 2.75v4c0 .138.112.25.25.25h12.5a.25.25 0 0 0 .25-.25v-4a.25.25 0 0 0-.25-.25H1.75a.25.25 0 0 0-.25.25Zm.25 5.75a.25.25 0 0 0-.25.25v4c0 .138.112.25.25.25h12.5a.25.25 0 0 0 .25-.25v-4a.25.25 0 0 0-.25-.25ZM7 4.75A.75.75 0 0 1 7.75 4h4.5a.75.75 0 0 1 0 1.5h-4.5A.75.75 0 0 1 7 4.75ZM7.75 10h4.5a.75.75 0 0 1 0 1.5h-4.5a.75.75 0 0 1 0-1.5ZM3 4.75A.75.75 0 0 1 3.75 4h.5a.75.75 0 0 1 0 1.5h-.5A.75.75 0 0 1 3 4.75ZM3.75 10h.5a.75.75 0 0 1 0 1.5h-.5a.75.75 0 0 1 0-1.5Z"></path></svg>',
  ),
}

export function bytes(n: number | null): string {
  if (n === null) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}
