// Use source offsets, not labels, as section identities within a draft revision.
// Keep the original bytes between headings (including CRLF and handwritten notes).
export function parseOutline(text) {
  const roots = [], nodes = [], stack = []
  const start = text.startsWith('\uFEFF') ? 1 : 0
  const lines = [...text.slice(start).matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/g)]
  const yamlEnd = /^---[ \t]*$/.test(lines[0][1])
    ? lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line[1])) : -1
  let fence = null, comment = false

  for (let i = yamlEnd + 1; i < lines.length; i++) {
    const line = lines[i][1]
    if (fence) {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)
      if (close?.[1].startsWith(fence)) fence = null
      continue
    }
    if (comment || /^ {0,3}<!--/.test(line)) {
      comment = !line.includes('-->')
      continue
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = open[1]
      continue
    }

    const prefix = /^ {0,3}(#{1,6})(?:[ \t]+|$)/.exec(line)
    const underline = !prefix && !/^(?: {4}|\t| {0,3}(?:>|[-+*] |\d+[.)] ))/.test(line)
      && /^ {0,3}(=+|-+)[ \t]*$/.exec(lines[i + 1]?.[1] || '')
    if (!prefix && !(underline && line.trim())) continue

    const offset = start + lines[i].index
    const level = prefix ? prefix[1].length : underline[1].startsWith('=') ? 1 : 2
    const indent = line.match(/^ */)[0].length
    const titleStart = prefix ? prefix[0].length : indent
    const raw = line.slice(titleStart)
    const title = (prefix ? raw.replace(/(?:^|[ \t]+)#+[ \t]*$/, '') : raw).trimEnd()
    const headingEnd = underline ? start + lines[i + 1].index + lines[i + 1][1].length : offset + line.length
    const node = {
      title, offset, level, headingEnd, line: i + 1, indent, titleStart: offset + titleStart,
      end: text.length, children: [], setext: !!underline,
    }
    while (stack.length && stack.at(-1).level >= level) stack.pop().end = offset
    const siblings = stack.at(-1)?.children ?? roots
    siblings.push(node)
    nodes.push(node)
    stack.push(node)
    if (underline) i++
  }
  return { roots, nodes }
}

export function selectedSections(text, offsets) {
  const wanted = new Set(offsets)
  const sections = []
  for (const { title, offset, end, level } of parseOutline(text).nodes) {
    if (wanted.has(offset) && offset >= (sections.at(-1)?.end ?? 0)) {
      sections.push({ title, offset, end, level, text: text.slice(offset, end) })
    }
  }
  return sections
}

function moveSection(text, nodes, node, target, placement) {
  if (!target || !['before', 'inside', 'after'].includes(placement)) throw new Error('请选择目标章节')
  if (target.offset >= node.offset && target.offset < node.end) throw new Error('不能移到自身或子章节中')
  const delta = target.level + Number(placement === 'inside') - node.level
  const moving = nodes.filter(n => n.offset >= node.offset && n.offset < node.end)
  if (moving.some(n => n.level + delta > 6)) throw new Error('移动后会超过六级标题')
  let body = text.slice(node.offset, node.end)
  if (delta !== 0) {
    const pieces = []
    let cursor = node.offset
    for (const n of moving) {
      const from = n.offset + n.indent
      pieces.push(text.slice(cursor, from), '#'.repeat(n.level + delta))
      if (n.setext) pieces.push(' ', n.title)
      cursor = n.setext ? n.headingEnd : from + n.level
    }
    pieces.push(text.slice(cursor, node.end))
    body = pieces.join('')
  }
  const anchor = placement === 'before' ? target.offset : target.end
  const rest = text.slice(0, node.offset) + text.slice(node.end)
  const at = anchor >= node.end ? anchor - (node.end - node.offset) : anchor
  const eol = text.match(/\r\n?|\n/)?.[0] ?? '\n'
  const join = (left, right) => left && left !== '\uFEFF' && right && !/[\r\n]$/.test(left)
    ? left + eol + right : left + right
  let next = join(join(rest.slice(0, at), body), rest.slice(at))
  if (!/[\r\n]$/.test(text)) next = next.replace(/(?:\r\n?|\n)$/, '')
  return next
}

export function previewEdit(text, revision, edit) {
  const { nodes } = parseOutline(text)
  const node = nodes.find(n => n.offset === edit.offset)
  if (!node) throw new Error('章节已变化，请重新选择')
  let nextText, before, after
  if ('title' in edit) {
    const title = edit.title.trim()
    if (!title || /[\r\n]/.test(title)) throw new Error('请输入单行标题')
    const gap = node.titleStart === node.offset + node.indent + node.level && !node.setext ? ' ' : ''
    const close = !node.title && text[node.titleStart] === '#' ? ' ' : ''
    nextText = text.slice(0, node.titleStart) + gap + title + close + text.slice(node.titleStart + node.title.length)
    before = text.slice(node.offset, node.headingEnd)
    const edited = parseOutline(nextText).nodes.find(n => n.offset === node.offset)
    if (edited?.title !== title) throw new Error('新标题会改变 Markdown 结构')
    after = nextText.slice(edited.offset, edited.headingEnd)
  } else {
    const target = nodes.find(n => n.offset === edit.target)
    nextText = moveSection(text, nodes, node, target, edit.placement)
    const updated = parseOutline(nextText).nodes
    if (updated.length !== nodes.length) throw new Error('移动会破坏 Markdown 结构，请先检查代码围栏')
    const titles = new Set(), repeats = new Set()
    for (const n of nodes) {
      if (titles.has(n.title)) repeats.add(n.title)
      titles.add(n.title)
    }
    const summary = (rows, value) => rows.map(n => {
      const heading = '  '.repeat(n.level - 1) + '#'.repeat(n.level) + ' ' + n.title
      if (!repeats.has(n.title)) return heading
      const excerpt = value.slice(n.headingEnd, n.children[0]?.offset ?? n.end).trim().split(/[\r\n]/, 1)[0]
      return heading + (excerpt ? '  ·  ' + excerpt.slice(0, 48) : '')
    }).join('\n')
    before = summary(nodes, text)
    after = summary(updated, nextText)
  }
  if (nextText === text) throw new Error('章节没有变化')
  return { text, revision, nextText, before, after }
}

export function applyEdit(plan, text, revision) {
  if (plan.text !== text || !Object.is(plan.revision, revision)) throw new Error('笔记已变化，请重新预览')
  return plan.nextText
}
