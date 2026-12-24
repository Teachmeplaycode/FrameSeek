// The keys an answer may consist of. A chord is written "Ctrl+Shift+B", several in a row "G Z".
export const MODIFIERS = ['Ctrl', 'Alt', 'Shift', 'Cmd']
export const VALID_KEY = /^(?:[A-Z0-9]|F(?:[1-9]|1[0-2])|Esc|Delete|Backspace|Tab|Enter|Space|Up|Down|Left|Right|Num(?:[0-9]|Div|Mul|Sub|Add|Dot)|[LMR]MB|Wheel(?:Up|Down)|[`\-=\[\]\\;',./])$/

const LABELS: Record<string, string> = {
  Up: '↑', Down: '↓', Left: '←', Right: '→', Space: '空格', Backspace: '退格', LMB: '左键', MMB: '中键', RMB: '右键',
  WheelUp: '滚轮上', WheelDown: '滚轮下', NumDiv: '/', NumMul: '*', NumSub: '-', NumAdd: '+', NumDot: '.',
}
export const keyLabel = (key: string) => LABELS[key] ?? key.replace(/^Num(?=\d)/, '')
const spoken = (key: string) => (key.startsWith('Num') ? '小键盘 ' : '') + keyLabel(key)

export function validChords(value: string) {
  const chords = value.split(' ')
  return chords.length <= 4 && chords.every(chord => {
    const keys = chord.split('+')
    const order = keys.slice(0, -1).map(k => MODIFIERS.indexOf(k))
    return VALID_KEY.test(keys.at(-1)!) && order.every((n, i) => n >= 0 && (!i || n > order[i - 1]!))
  })
}
export const describeChords = (value: string) => value.split(' ').map(c => c.split('+').map(spoken).join(' + ')).join('，然后 ')
