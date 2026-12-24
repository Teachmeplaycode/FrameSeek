import { defaultHighlightStyle, HighlightStyle } from '@codemirror/language'

/** Code in one ink: names in grey, keywords in full light, the rest darker. Pixel type has no bold. */
const inks: Record<string, { color: string; fontWeight?: string; fontStyle?: string }> = {
  '#708': { color: 'var(--ink)' }, // keywords
  '#219': { color: 'var(--muted)' }, // atoms, booleans
  '#164': { color: 'var(--muted)' }, // literals
  '#a11': { color: 'var(--muted)' }, // strings
  '#e40': { color: 'var(--muted)' }, // escapes
  '#940': { color: 'var(--faint)', }, // comments
  '#f00': { color: 'var(--alert)' }, // invalid
}

export const inkHighlightStyle = HighlightStyle.define(defaultHighlightStyle.specs.map((spec) =>
  typeof spec.color === 'string' ? { ...spec, ...(inks[spec.color] ?? { color: 'var(--code)' }) } : spec))
