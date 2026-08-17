export interface DiffLine {
  type: 'add' | 'del' | 'ctx' | 'meta'
  text: string
  oldNo: number | null
  newNo: number | null
}

export interface DiffHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLine[]
}

export interface DiffFile {
  oldPath: string
  newPath: string
  status: 'added' | 'deleted' | 'modified' | 'renamed' | 'copied' | 'type'
  isBinary: boolean
  additions: number
  deletions: number
  hunks: DiffHunk[]
  oldMode?: string
  newMode?: string
  /** Set when the file's patch was too large and hunks were dropped. */
  truncated?: boolean
}

const MAX_LINES_PER_FILE = 5000

/** Parse `git diff` unified output (with -M rename detection) into a structured model. */
export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = []
  const lines = text.split('\n')
  let i = 0
  let cur: DiffFile | null = null
  let hunk: DiffHunk | null = null
  let oldNo = 0
  let newNo = 0
  let lineCount = 0

  const stripPrefix = (p: string) => (p.startsWith('a/') || p.startsWith('b/') ? p.slice(2) : p)
  const unquote = (p: string) => {
    if (p.startsWith('"') && p.endsWith('"')) {
      try {
        return JSON.parse(p)
      } catch {
        return p.slice(1, -1)
      }
    }
    return p
  }

  while (i < lines.length) {
    const line = lines[i]!
    if (line.startsWith('diff --git ')) {
      // diff --git a/path b/path
      const rest = line.slice('diff --git '.length)
      let oldPath: string
      let newPath: string
      const m = rest.match(/^"?a\/(.+?)"? "?b\/(.+?)"?$/)
      if (m) {
        oldPath = unquote(m[1]!.startsWith('"') ? m[1]! : m[1]!)
        newPath = unquote(m[2]!)
      } else {
        const half = Math.floor(rest.length / 2)
        oldPath = stripPrefix(rest.slice(0, half).trim())
        newPath = stripPrefix(rest.slice(half).trim())
      }
      cur = {
        oldPath,
        newPath,
        status: 'modified',
        isBinary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      }
      files.push(cur)
      hunk = null
      lineCount = 0
      i++
      continue
    }
    if (!cur) {
      i++
      continue
    }
    if (line.startsWith('@@')) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/)
      if (m) {
        hunk = {
          header: line,
          oldStart: Number(m[1]),
          oldLines: m[2] === undefined ? 1 : Number(m[2]),
          newStart: Number(m[3]),
          newLines: m[4] === undefined ? 1 : Number(m[4]),
          lines: [],
        }
        oldNo = hunk.oldStart
        newNo = hunk.newStart
        if (lineCount < MAX_LINES_PER_FILE) cur.hunks.push(hunk)
        else cur.truncated = true
      }
      i++
      continue
    }
    if (
      hunk &&
      (line.startsWith('+') ||
        line.startsWith('-') ||
        line.startsWith(' ') ||
        line === '\\ No newline at end of file' ||
        line.startsWith('\\'))
    ) {
      lineCount++
      if (line.startsWith('+')) {
        cur.additions++
        if (lineCount <= MAX_LINES_PER_FILE)
          hunk.lines.push({ type: 'add', text: line.slice(1), oldNo: null, newNo: newNo })
        newNo++
      } else if (line.startsWith('-')) {
        cur.deletions++
        if (lineCount <= MAX_LINES_PER_FILE)
          hunk.lines.push({ type: 'del', text: line.slice(1), oldNo: oldNo, newNo: null })
        oldNo++
      } else if (line.startsWith('\\')) {
        if (lineCount <= MAX_LINES_PER_FILE)
          hunk.lines.push({ type: 'meta', text: line, oldNo: null, newNo: null })
      } else {
        if (lineCount <= MAX_LINES_PER_FILE)
          hunk.lines.push({ type: 'ctx', text: line.slice(1), oldNo: oldNo, newNo: newNo })
        oldNo++
        newNo++
      }
      if (lineCount > MAX_LINES_PER_FILE) cur.truncated = true
      i++
      continue
    }
    // Extended header lines
    if (line.startsWith('new file mode ')) {
      cur.status = 'added'
      cur.newMode = line.slice('new file mode '.length)
    } else if (line.startsWith('deleted file mode ')) {
      cur.status = 'deleted'
      cur.oldMode = line.slice('deleted file mode '.length)
    } else if (line.startsWith('rename from ')) {
      cur.status = 'renamed'
      cur.oldPath = unquote(line.slice('rename from '.length))
    } else if (line.startsWith('rename to ')) {
      cur.newPath = unquote(line.slice('rename to '.length))
    } else if (line.startsWith('copy from ')) {
      cur.status = 'copied'
    } else if (line.startsWith('old mode ')) {
      cur.oldMode = line.slice('old mode '.length)
    } else if (line.startsWith('new mode ')) {
      cur.newMode = line.slice('new mode '.length)
    } else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      cur.isBinary = true
    } else if (line.startsWith('--- ')) {
      const p = line.slice(4)
      if (p === '/dev/null') cur.status = cur.status === 'modified' ? 'added' : cur.status
    } else if (line.startsWith('+++ ')) {
      const p = line.slice(4)
      if (p === '/dev/null') cur.status = 'deleted'
    }
    i++
  }
  return files
}

export interface DiffStat {
  files: number
  additions: number
  deletions: number
}

export function diffStat(files: DiffFile[]): DiffStat {
  return files.reduce(
    (acc, f) => {
      acc.files++
      acc.additions += f.additions
      acc.deletions += f.deletions
      return acc
    },
    { files: 0, additions: 0, deletions: 0 },
  )
}
