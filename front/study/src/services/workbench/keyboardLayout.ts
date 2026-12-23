import { MODIFIERS, VALID_KEY } from './keyboard'

// Rows of a keyboard as [key, width]. Keys without a width are one unit wide.
const letters = (row: string) => [...row]
const F = Array.from({ length: 12 }, (_, i) => 'F' + (i + 1))

type Row = (string | [string, number])[]
export const BOARD: Row[] = [
  [['Esc', 1.5], ...F, ['Delete', 1.5]],
  ['`', ...letters('1234567890'), '-', '=', ['Backspace', 2]],
  [['Tab', 1.5], ...letters('QWERTYUIOP'), '[', ']', ['\\', 1.5]],
  [['', 1.75], ...letters('ASDFGHJKL'), ';', "'", ['Enter', 2.25]],
  [['Shift', 2.25], ...letters('ZXCVBNM'), ',', '.', '/', ['', .75], 'Up', ['', 1]],
  [['Ctrl', 1.5], ['Alt', 1.5], ['Cmd', 1.5], ['Space', 6.5], ['', .75], 'Left', 'Down', 'Right', ['', .25]],
]
export const PAD: Row[] = [
  ['Num7', 'Num8', 'Num9', 'NumDiv'],
  ['Num4', 'Num5', 'Num6', 'NumMul'],
  ['Num1', 'Num2', 'Num3', 'NumSub'],
  [['Num0', 2], 'NumDot', 'NumAdd'],
]
export const MOUSE: Row[] = [['LMB', 'MMB', 'RMB'], ['WheelUp', 'WheelDown']]
// The same keys for a narrow screen, a page at a time.
export const PAGES: { name: string; rows: Row[] }[] = [
  { name: '字母', rows: [letters('QWERTYUIOP'), [['', .5], ...letters('ASDFGHJKL'), ['', .5]],
    [...letters('ZXCVBNM'), ['Backspace', 3]], [['Tab', 2], ['Space', 5], ['Enter', 3]]] },
  { name: '数字符号', rows: [letters('1234567890'), ['-', '=', '[', ']', '\\', ';', "'", '`', ',', '.'], [['/', 2], ['Esc', 4], ['Delete', 4]]] },
  { name: '功能键', rows: [F.slice(0, 6), F.slice(6), ['Left', 'Up', 'Down', 'Right']] },
  { name: '小键盘 鼠标', rows: [...PAD, ...MOUSE] },
]

const CODES: Record<string, string> = {
  Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Backquote: '`',
  Comma: ',', Period: '.', Slash: '/', Escape: 'Esc', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  NumpadDivide: 'NumDiv', NumpadMultiply: 'NumMul', NumpadSubtract: 'NumSub', NumpadAdd: 'NumAdd', NumpadDecimal: 'NumDot', NumpadEnter: 'Enter',
}
type Pressed = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>

export function heldModifiers(e: Pressed) {
  return MODIFIERS.filter((_, i) => [e.ctrlKey, e.altKey, e.shiftKey, e.metaKey][i])
}
/** The chord of a key press, or '' while only modifiers are down. */
export function chordOf(e: Pressed) {
  // The letter printed on the key. With Alt held macOS reports another character, so fall back to its place.
  const key = /^[a-z]$/i.test(e.key) ? e.key.toUpperCase()
    : CODES[e.code] ?? e.code.replace(/^(?:Key|Digit)(?=.$)/, '').replace(/^Numpad(?=\d$)/, 'Num')
  return VALID_KEY.test(key) ? [...heldModifiers(e), key].join('+') : ''
}
