// conditionReference.ts
const REFERENCE_PATTERNS = [
  /(?:见|如|据|根据|参见|参看|参照|结合|看|观察|分析|比较)\s*(?:下|上|左|右|该|本|此)?\s*[图表](?![书面])/,
  /(?:下|上|左|右|该|本|此)\s*[图表](?![书面])/,
  /[图表]\s*[（(]?\s*[0-9一二三四五六七八九十]+(?:[-－—.．][0-9一二三四五六七八九十]+)*\s*[）)]?/,
]

export function referencesCondition(text: string): boolean {
  return REFERENCE_PATTERNS.some((pattern) => pattern.test(text))
}
