import { EditorState, Prec, type Extension } from '@codemirror/state'
import { EditorView, keymap, tooltips } from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'
import {
  acceptCompletion, autocompletion, completionKeymap, snippetCompletion, startCompletion,
  type Completion, type CompletionContext, type CompletionSource,
} from '@codemirror/autocomplete'

const keywords: Record<string, string> = {
  java: 'abstract boolean break byte case catch char class continue default do double else enum extends false final float for if implements import instanceof int interface long new null package private protected public record return short static super switch this throw throws true try var void while String StringBuilder System Math Arrays Collections List ArrayList HashMap HashSet Map Set Integer Double',
  py: 'and as assert async await break class continue def elif else except False finally for from if import in is lambda None not or pass raise return True try while with yield dict str float int bool list set tuple',
  cpp: 'auto bool break case char class const constexpr continue default double else false float for if include int long namespace new nullptr private public return short signed sizeof static string struct switch template true unsigned using vector void while std cin cout endl',
  js: 'async await break case catch class const continue default do else export false for function if import let map new null of return static switch this throw true try typeof undefined var while yield Array Math Object Number console',
  sql: 'SELECT DISTINCT FROM WHERE AND OR IN AS ON GROUP BY ORDER ASC DESC LIMIT HAVING JOIN LEFT RIGHT INNER OUTER UNION INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE PRIMARY KEY NULL',
  xml: 'project dependencies dependency groupId artifactId version scope properties parent build plugins plugin',
}

function words(labels: string, type = 'keyword', detail = ''): Completion[] {
  return labels.split(' ').map(label => ({ label, type, detail }))
}

function template(label: string, code: string, detail: string, type = 'snippet') {
  return snippetCompletion(code, { label, detail, type, boost: 12 })
}
function calls(names: string, owner: string) {
  return names.split(' ').map(name => {
    const noArgs = name.endsWith('()')
    const label = noArgs ? name.slice(0, -2) : name
    return template(label, label + (noArgs ? '()#{}' : '(#{})'), owner + (noArgs ? ' ()' : ' (…)'), 'method')
  })
}

const commonLoop = 'for (int #{i} = 0; #{i} < #{n}; #{i}++) {\n\t#{}\n}'
const snippets: Record<string, Completion[]> = {
  java: [
    template('for', commonLoop, '计数循环'),
    template('foreach', 'for (#{String} #{item} : #{items}) {\n\t#{}\n}', '遍历集合'),
    template('if', 'if (#{condition}) {\n\t#{}\n}', '条件分支'),
    template('sout', 'System.out.println(#{});', 'System.out.println'),
    template('psvm', 'public static void main(String[] args) {\n\t#{}\n}', 'main 方法'),
    ...words('Override Service Repository Controller RestController RequestMapping GetMapping PostMapping PutMapping DeleteMapping RequestParam PathVariable RequestBody Autowired EnableCaching', 'class', '注解'),
  ],
  py: [
    template('for', 'for #{i} in range(#{n}):\n\t#{}', '计数循环'),
    template('def', 'def #{name}(#{args}):\n\t#{}', '定义函数'),
    ...calls('print sum max min range len sorted zip enumerate round abs input map reversed', 'Python'),
  ],
  cpp: [
    template('for', commonLoop, '计数循环'),
    template('foreach', 'for (auto #{x} : #{items}) {\n\t#{}\n}', '遍历容器'),
    template('main', 'int main() {\n\t#{}\n\treturn 0;\n}', 'main 函数'),
    ...calls('max min sort accumulate lower_bound upper_bound reverse abs', 'C++'),
  ],
  js: [
    template('for', 'for (let #{i} = 0; #{i} < #{n}; #{i}++) {\n\t#{}\n}', '计数循环'),
    template('log', 'console.log(#{});', 'console.log'),
    template('reduce', 'reduce((#{sum}, #{x}) => #{sum} + #{x}, 0)', '求和'),
  ],
  sql: [...calls('SUM AVG COUNT MAX MIN', 'SQL'), template('select', 'SELECT #{columns}\nFROM #{table}\nWHERE #{condition}', '查询')],
  xml: [template('dependency', '<dependency>\n\t<groupId>#{group}</groupId>\n\t<artifactId>#{artifact}</artifactId>\n</dependency>', 'Maven 依赖')],
}

const members: Record<string, Completion[]> = {
  String: calls('length() charAt substring equals isEmpty() indexOf contains split toCharArray() trim() startsWith endsWith replace', 'String'),
  StringBuilder: calls('append length() reverse() setCharAt toString()', 'StringBuilder'),
  System: words('out err in', 'property', 'System'),
  out: calls('println print printf', 'System.out'),
  Math: calls('max min abs pow sqrt floor ceil round log', 'Math'),
  Arrays: calls('fill sort copyOf asList toString', 'Arrays'),
  List: calls('get add size() remove contains isEmpty() stream() of', 'List'),
  Map: calls('get put getOrDefault containsKey keySet() size() remove', 'Map'),
  JdbcTemplate: calls('query queryForObject update queryForList', 'JdbcTemplate'),
  Array: words('length', 'property', '数组'),
  console: calls('log warn error', 'console'),
  js: [...words('length', 'property'), ...calls('map reduce filter forEach sort push pop() slice join includes', 'JavaScript')],
  cpp: calls('size() push_back pop_back() begin() end() empty() front() back() clear()', 'C++'),
  py: calls('append extend pop() count sort() split join strip() get items() keys() values()', 'Python'),
}

function javaMembers(owner: string, source: string): Completion[] {
  if (Object.hasOwn(members, owner)) return members[owner]!
  // Reuse the types and methods visible in the exercise, including read-only files.
  const declarations = source.matchAll(/\b([A-Z]\w*|int|long|double|boolean|char)(?:<[^>\n]+>)?(\s*(?:\[\s*\]\s*)+)?\s+([A-Za-z_$][\w$]*)/g)
  for (const [, type, array, variable] of declarations) {
    if (variable !== owner || !type) continue
    if (array) return members.Array!
    const key = type.replace(/^(?:Array|Linked)(?=List$)|^(?:Hash|Tree)(?=Map$)/, '')
    if (Object.hasOwn(members, key)) return members[key]!
    const body = source.split(new RegExp('\\b(?:class|record|interface)\\s+' + type + '\\b'))[1]?.split(/\b(?:class|record|interface)\s+/)[0]
    if (body) {
      const methods = [...body.matchAll(/\b(?:public|protected|default|static)\s+[\w<>,.?[\] ]+?\s+(\w+)\s*\(/g)].map(m => m[1]!)
      if (methods.length) return calls([...new Set(methods)].join(' '), type)
    }
  }
  return [...members.String!, ...members.List!, ...members.Map!]
}

function localWords(source: string, current: string, reserved: Set<string>): Completion[] {
  const results: Completion[] = []
  const seen = new Set(reserved)
  for (const [name] of source.matchAll(/\b[A-Za-z_]\w{1,60}\b/g)) {
    if (name === current || seen.has(name)) continue
    seen.add(name)
    results.push({ label: name, type: 'variable', detail: '本题', boost: 3 })
    if (results.length >= 240) break
  }
  return results
}

export function codeSource(file: string, peers: () => string = () => ''): CompletionSource {
  const suffix = file.toLowerCase().split('.').pop()!
  const lang = ({ python: 'py', javascript: 'js', c: 'cpp', h: 'cpp', hpp: 'cpp' } as Record<string, string>)[suffix] ?? suffix
  const base = Object.hasOwn(snippets, lang) ? snippets[lang]! : []
  const reserved = new Set(base.map(item => item.label))
  const options = [...base, ...words(Object.hasOwn(keywords, lang) ? keywords[lang]! : '').filter(item => item.label && !reserved.has(item.label))]
  const used = new Set(options.map(item => item.label))

  return (context: CompletionContext) => {
    const { state, pos } = context
    if (state.readOnly || !state.selection.main.empty) return null
    if (!context.explicit && /Comment|String|CharLiteral/.test(syntaxTree(state).resolveInner(pos, -1).name)) return null
    const word = context.matchBefore(/[A-Za-z_$][\w$]*$/)
    let from = word?.from ?? pos
    const left = state.sliceDoc(Math.max(0, from - 90), from)
    const member = left.match(/([A-Za-z_$][\w$]*)\.$/)
    if (!word && !member && !context.explicit) return null
    const source = state.doc.toString() + '\n' + peers()
    let found: Completion[]
    if (member && ['java', 'py', 'js', 'cpp'].includes(lang)) {
      const owner = member[1]!
      found = lang === 'java' ? javaMembers(owner, source)
        : lang === 'js' && ['console', 'Math'].includes(owner) ? members[owner]! : members[lang]!
    } else if (lang === 'java' && left.endsWith('@')) {
      found = options.filter(item => item.detail === '注解')
    } else {
      found = [...options, ...localWords(source, word?.text ?? '', used)]
      if (lang === 'xml' && left.endsWith('<')) {
        // XML snippets include the opening angle bracket.
        found = found.map(item => item.type === 'snippet' ? item : { ...item, apply: '<' + item.label })
        from--
        found = found.map(item => ({ ...item, label: '<' + item.label }))
      }
    }
    if (!found.length) return null
    return { from, options: found, validFor: /^[\w$]*$/ }
  }
}

export function localCompletions(file: string, peers?: () => string): Extension {
  return [
    EditorState.allowMultipleSelections.of(true),
    tooltips({ parent: document.body }),
    autocompletion({
      override: [codeSource(file, peers)], activateOnTypingDelay: 80, interactionDelay: 0,
      defaultKeymap: false, maxRenderedOptions: 45,
    }),
    Prec.highest(keymap.of([
      { key: 'Tab', run: acceptCompletion },
      { key: 'Alt-/', run: startCompletion },
      ...completionKeymap,
    ])),
    EditorView.theme({
      '.cm-tooltip.cm-tooltip-autocomplete': {
        backgroundColor: 'var(--panel-solid)', color: 'var(--ink)', border: '1px solid var(--line-strong)',
        boxShadow: '0 6px 20px #131f3820', borderRadius: '8px', overflow: 'hidden', maxWidth: 'min(400px, 88vw)',
      },
      '.cm-tooltip-autocomplete > ul': { font: '13px/1.8 var(--mono)', maxHeight: 'min(240px, 36vh)' },
      '.cm-tooltip-autocomplete > ul > li': { padding: '1px 8px' },
      '.cm-tooltip-autocomplete > ul > li[aria-selected]': { background: 'var(--blue-wash)', color: 'var(--blue)' },
      '.cm-completionMatchedText': { fontWeight: '700', textDecoration: 'none', color: 'var(--blue)' },
      '.cm-completionDetail': { fontStyle: 'normal', fontSize: '11px', opacity: '.72', paddingRight: '4px' },
    }),
  ]
}
