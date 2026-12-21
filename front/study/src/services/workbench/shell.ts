import type { ExerciseFile } from './spec'

export const shellHelp = 'ls · pwd · cat 文件 · grep 关键词 [文件] · head / tail -n N · sort · uniq · wc -l · 管道 | · 重定向 > 文件'
const name = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,89}$/

function lines(text: string) {
  return text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : []
}

function stage(expression: string, input: string | undefined, files: Map<string, string>) {
  // Small literal-only vocabulary. No shell, substitutions, host paths or regex from a command.
  const words = expression.match(/"[^"]*"|'[^']*'|[^\s'"]+/g) ?? []
  if (words.join(' ') !== expression.trim().replace(/\s+/g, ' ')) throw Error('请检查引号或空格')
  const [cmd, ...args] = words.map(w => /^['"]/.test(w) ? w.slice(1, -1) : w)
  if (!cmd) throw Error('缺少命令')
  if (cmd === 'help') return shellHelp
  if (cmd === 'pwd') return '/practice'
  if (cmd === 'ls' && !args.length) return [...files.keys()].sort().join('  ')
  if (!['cat', 'grep', 'head', 'tail', 'sort', 'uniq', 'wc'].includes(cmd)) throw Error('暂不支持这条命令，输入 help 查看用法')
  const keyword = cmd === 'grep' ? args.shift() : ''
  if (keyword === undefined) throw Error('请提供要查找的文本')
  let count = 10
  if (cmd === 'head' || cmd === 'tail') {
    if (args[0] === '-n') {
      args.shift()
      const n = args.shift()
      if (!n || !/^\d{1,5}$/.test(n)) throw Error('请在 -n 后输入非负整数')
      count = Number(n)
    }
  }
  if (cmd === 'wc' && args.shift() !== '-l') throw Error('这里支持 wc -l')
  if (args.length > 1) throw Error('每次最多读一个文件')
  const file = args[0]
  const source = file ? files.get(file) : input
  if (source === undefined) throw Error(file ? `找不到文件 ${file}` : '请提供文件名或管道输入')
  const data = lines(source)
  switch (cmd) {
    case 'grep': return data.filter(s => s.includes(keyword)).join('\n')
    case 'head': return data.slice(0, count).join('\n')
    case 'tail': return count ? data.slice(-count).join('\n') : ''
    case 'sort': return data.sort().join('\n')
    case 'uniq': return data.filter((v, i) => !i || v !== data[i - 1]).join('\n')
    case 'wc': return String(data.length) + (file ? ' ' + file : '')
    default: return source
  }
}

export type Line = { command: string; output: string; error?: boolean }

export function simulate(files: ExerciseFile[], history: string[]) {
  const disk = new Map(files.map(f => [f.name, f.content]))
  const log: Line[] = []
  for (const command of history.slice(0, 50)) {
    try {
      const [pipe, target, extra] = command.split('>').map(s => s.trim())
      const stages = pipe!.split('|')
      if (stages.length > 8 || extra !== undefined || command.length > 320) throw Error('请缩短命令，每行最多重定向一次')
      let output: string | undefined
      for (const part of stages) output = stage(part, output, disk)
      if (target !== undefined) {
        if (!name.test(target)) throw Error('请使用本目录的简单文件名')
        if (files.some(f => f.name === target)) throw Error('原始文件只读，请另存新文件')
        if (!disk.has(target) && disk.size >= 20) throw Error('文件数量已达上限')
        disk.set(target, output ?? '')
      }
      log.push({ command, output: target ? '' : output ?? '' })
    } catch (e) {
      log.push({ command, output: e instanceof Error ? e.message : '命令无效', error: true })
    }
  }
  return { disk, log }
}
