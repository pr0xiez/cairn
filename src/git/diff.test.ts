import { describe, expect, it } from 'vitest'
import { diffStat, parseUnifiedDiff } from './diff.ts'

const SAMPLE = `diff --git a/README.md b/README.md
index 1234567..89abcde 100644
--- a/README.md
+++ b/README.md
@@ -1,3 +1,4 @@
 # Title
-old line
+new line
+another
 tail
diff --git a/new.txt b/new.txt
new file mode 100644
index 0000000..e69de29
--- /dev/null
+++ b/new.txt
@@ -0,0 +1 @@
+hello
\\ No newline at end of file
diff --git a/old.txt b/renamed.txt
similarity index 100%
rename from old.txt
rename to renamed.txt
diff --git a/img.png b/img.png
index 1111111..2222222 100644
Binary files a/img.png and b/img.png differ
`

describe('parseUnifiedDiff', () => {
  it('parses files, hunks, line numbers, renames and binaries', () => {
    const files = parseUnifiedDiff(SAMPLE)
    expect(files).toHaveLength(4)
    const readme = files[0]!
    expect(readme.newPath).toBe('README.md')
    expect(readme.status).toBe('modified')
    expect(readme.additions).toBe(2)
    expect(readme.deletions).toBe(1)
    const lines = readme.hunks[0]!.lines
    expect(lines.map((l) => l.type)).toEqual(['ctx', 'del', 'add', 'add', 'ctx'])
    expect(lines[0]).toMatchObject({ oldNo: 1, newNo: 1 })
    expect(lines[1]).toMatchObject({ oldNo: 2, newNo: null })
    expect(lines[2]).toMatchObject({ oldNo: null, newNo: 2 })
    expect(lines[4]).toMatchObject({ oldNo: 3, newNo: 4 })
    expect(files[1]!.status).toBe('added')
    expect(files[1]!.hunks[0]!.lines.some((l) => l.type === 'meta')).toBe(true)
    expect(files[2]!.status).toBe('renamed')
    expect(files[2]!.oldPath).toBe('old.txt')
    expect(files[2]!.newPath).toBe('renamed.txt')
    expect(files[3]!.isBinary).toBe(true)
    expect(diffStat(files)).toEqual({ files: 4, additions: 3, deletions: 1 })
  })
})
