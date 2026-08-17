/* Cairn front-end helpers: relative times, copy buttons, live job logs, confirms. */
(() => {
  function relTime(iso) {
    var d = new Date(iso), diff = (Date.now() - d.getTime()) / 1000
    if (diff < 45) return 'just now'
    var units = [[60, 'second'], [3600, 'minute'], [86400, 'hour'], [86400 * 30, 'day'], [86400 * 365, 'month'], [Infinity, 'year']]
    var prev = 1, name = 'second'
    for (var i = 0; i < units.length; i++) { if (diff < units[i][0]) { name = i === 0 ? 'second' : units[i - 1][1]; prev = i === 0 ? 1 : units[i - 1][0]; break } }
    var n = Math.floor(diff / prev)
    return n + ' ' + name + (n === 1 ? '' : 's') + ' ago'
  }
  function refreshTimes() {
    document.querySelectorAll('time[datetime]').forEach((t) => {
      if (t.getAttribute('data-static')) return
      t.textContent = relTime(t.getAttribute('datetime'))
      t.title = new Date(t.getAttribute('datetime')).toLocaleString()
    })
  }
  refreshTimes(); setInterval(refreshTimes, 30000)

  document.addEventListener('click', (e) => {
    var btn = e.target.closest('[data-copy]')
    if (btn) {
      var text = btn.getAttribute('data-copy')
      navigator.clipboard.writeText(text).then(() => { var o = btn.textContent; btn.textContent = 'Copied!'; setTimeout(() => { btn.textContent = o }, 1200) })
    }
    var conf = e.target.closest('[data-confirm]')
    if (conf && !window.confirm(conf.getAttribute('data-confirm'))) { e.preventDefault(); e.stopPropagation() }
    var grp = e.target.closest('.log-view .line.group')
    if (grp) {
      var next = grp.nextElementSibling
      var hide = !grp.classList.contains('open')
      grp.classList.toggle('open', hide)
      while (next && !next.classList.contains('group')) { next.classList.toggle('collapsed', !hide); next = next.nextElementSibling }
    }
  })
  document.addEventListener('submit', (e) => {
    var f = e.target
    if (f.getAttribute('data-confirm') && !window.confirm(f.getAttribute('data-confirm'))) e.preventDefault()
  })

  // Live log streaming
  var log = document.querySelector('[data-log-stream]')
  if (log) {
    var url = log.getAttribute('data-log-stream')
    var lineNo = log.querySelectorAll('.line').length
    var buffer = ''
    var autoscroll = true
    log.addEventListener('scroll', () => { autoscroll = log.scrollTop + log.clientHeight >= log.scrollHeight - 30 })
    function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }
    function ansi(s) {
      var out = '', open = false, re = /\x1b\[([0-9;]*)m/g, last = 0, m
      var colors = { 30: '#000', 31: '#ff7b72', 32: '#3fb950', 33: '#d29922', 34: '#58a6ff', 35: '#bc8cff', 36: '#39c5cf', 37: '#e6edf3', 90: '#6e7681', 91: '#ffa198', 92: '#56d364', 93: '#e3b341', 94: '#79c0ff', 95: '#d2a8ff', 96: '#56d4dd', 97: '#fff' }
      while ((m = re.exec(s)) !== null) {
        out += esc(s.slice(last, m.index)); last = m.index + m[0].length
        var codes = (m[1] || '0').split(';'), styles = []
        for (var i = 0; i < codes.length; i++) { var c = parseInt(codes[i] || '0', 10); if (c === 0) { if (open) { out += '</span>'; open = false } } else if (c === 1) styles.push('font-weight:bold') else if (colors[c]) styles.push('color:' + colors[c]) }
        if (styles.length) { if (open) out += '</span>'; out += '<span style="' + styles.join(';') + '">'; open = true }
      }
      out += esc(s.slice(last)); if (open) out += '</span>'
      return out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    }
    function addLine(text) {
      lineNo++
      var div = document.createElement('div')
      var cls = 'line'
      var body = text
      if (/^##\[group\]/.test(text)) { cls += ' group open'; body = text.replace(/^##\[group\]/, '▸ ') }
      else if (/^##\[endgroup\]/.test(text)) { return }
      else if (/^##\[error\]/.test(text)) { cls += ' error'; body = text.replace(/^##\[error\]/, '') }
      else if (/^##\[warning\]/.test(text)) { cls += ' warning'; body = text.replace(/^##\[warning\]/, '') }
      div.className = cls
      div.innerHTML = '<span class="ln">' + lineNo + '</span><span class="text">' + ansi(body) + '</span>'
      log.appendChild(div)
      if (autoscroll) log.scrollTop = log.scrollHeight
    }
    var es = new EventSource(url)
    es.addEventListener('log', (ev) => {
      var data = JSON.parse(ev.data)
      buffer += data.content
      var parts = buffer.split('\n')
      buffer = parts.pop()
      parts.forEach(addLine)
    })
    es.addEventListener('done', (ev) => {
      if (buffer) { addLine(buffer); buffer = '' }
      es.close()
      var data = {}
      try { data = JSON.parse(ev.data) } catch (e) {}
      if (data.reload !== false) setTimeout(() => { window.location.reload() }, 600)
    })
    es.onerror = () => { /* browser retries automatically */ }
  }

  // Auto-refresh pages that ask for it while something is running
  var refresh = document.querySelector('[data-refresh-ms]')
  if (refresh) setTimeout(() => { window.location.reload() }, parseInt(refresh.getAttribute('data-refresh-ms'), 10))
})()
