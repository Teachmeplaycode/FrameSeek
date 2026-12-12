export const MATH_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
const CONTAINERS = new Set(['oMath', 'oMathPara', 'e', 'num', 'den', 'sub', 'sup', 'deg', 'fName', 'lim'])
const SCRIPTS = new Set(['sSup', 'sSub', 'sSubSup', 'sPre'])
const ESCAPES: Record<string, string> = {
  '\\': '\\backslash ', '{': '\\{', '}': '\\}', '_': '\\_', '^': '\\text{\\textasciicircum}',
  '%': '\\%', '$': '\\$', '&': '\\&', '#': '\\#', '~': '\\text{\\textasciitilde}',
}
const UNSUPPORTED = Symbol('unsupported')

const escapeText = (text: string) => Array.from(text, (ch) => ESCAPES[ch] ?? ch).join('')
const group = (text: string) => (/^[0-9A-Za-z]$/.test(text) ? text : `{${text}}`)
const isOn = (value: string | null) =>
  value === null || !['0', 'false', 'off', 'no'].includes(value.trim().toLowerCase())

function findChild(el: Element, local: string): Element | undefined {
  return Array.from(el.children).find((c) => c.namespaceURI === MATH_NS && c.localName === local)
}

function child(el: Element, local: string): Element {
  const found = findChild(el, local)
  if (found) return found
  throw UNSUPPORTED
}

function required(el: Element, local: string): string {
  const value = render(child(el, local))
  if (!value.trim()) throw UNSUPPORTED
  return value
}

const mathAttr = (el: Element, local: string) =>
  el.getAttributeNS(MATH_NS, local) ?? el.getAttribute(`m:${local}`) ?? el.getAttribute(local)

function renderChildren(el: Element): string {
  return Array.from(el.children).filter((c) => !c.localName.endsWith('Pr')).map(render).join('')
}

function renderScript(el: Element, kind: string): string {
  const base = required(el, 'e')
  if (kind === 'sSup') return `${group(base)}^{${required(el, 'sup')}}`
  if (kind === 'sSub') return `${group(base)}_{${required(el, 'sub')}}`
  const sub = required(el, 'sub')
  const sup = required(el, 'sup')
  return kind === 'sSubSup' ? `${group(base)}_{${sub}}^{${sup}}` : `{}_{${sub}}^{${sup}}${group(base)}`
}

function render(el: Element): string {
  if (el.namespaceURI !== MATH_NS) throw UNSUPPORTED
  const local = el.localName
  if (local === 't') return escapeText(el.textContent ?? '')
  if (local === 'r') return renderChildren(el)
  if (local === 'f') {
    const properties = findChild(el, 'fPr')
    const kind = properties && findChild(properties, 'type')
    if (kind && !['bar', 'lin', 'skw'].includes(mathAttr(kind, 'val') ?? '')) throw UNSUPPORTED
    return `\\frac{${required(el, 'num')}}{${required(el, 'den')}}`
  }
  if (local === 'rad') {
    const radPr = findChild(el, 'radPr')
    const hide = radPr ? findChild(radPr, 'degHide') : undefined
    const deg = findChild(el, 'deg')
    const degree = deg ? render(deg) : ''
    if ((hide && isOn(mathAttr(hide, 'val'))) || !degree.trim()) return `\\sqrt{${required(el, 'e')}}`
    return `\\sqrt[${degree}]{${required(el, 'e')}}`
  }
  if (SCRIPTS.has(local)) return renderScript(el, local)
  if (CONTAINERS.has(local)) return renderChildren(el)
  if (local.endsWith('Pr')) return ''
  throw UNSUPPORTED
}

function readable(el: Element): string {
  if (el.localName === 't') return el.textContent ?? ''
  if (el.namespaceURI === MATH_NS && ['m', 'mr'].includes(el.localName)) {
    const cells = Array.from(el.children).filter(child => !child.localName.endsWith('Pr'))
    return '[' + cells.map(readable).join(', ') + ']'
  }
  return Array.from(el.children).map(readable).join('')
}

function rawText(el: Element): string {
  try {
    return readable(el)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
  }
  return [el, ...Array.from(el.getElementsByTagName('*'))]
    .filter((node) => node.localName === 't')
    .map((node) => node.textContent ?? '')
    .join('')
}

export function renderOmml(element: Element): string {
  try {
    const latex = render(element)
    return latex.trim() ? `\\(${latex}\\)` : ''
  } catch (error) {
    if (error !== UNSUPPORTED && !(error instanceof RangeError)) throw error
    return `【公式待核对】${rawText(element)}`
  }
}
