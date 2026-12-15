/** Three distinct residents, a hit on the oldest, then a compulsory replacement. */
export function makeLruVariant(seed: number) {
  const a = (seed % 9) + 1
  const b = (a + Math.floor(seed / 9) % 3) % 9 + 1
  const c = (a + 3) % 9 + 1
  const d = (a + 6) % 9 + 1
  const residents = [a, b, c]
  const offset = seed % residents.length
  return {
    capacity: 3,
    accesses: [a, b, c, a, d],
    options: residents.slice(offset).concat(residents.slice(0, offset)),
    answer: b,
  }
}
