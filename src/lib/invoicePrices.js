export const DURATIONS = ['60', '45', '30']
export const PRICE_TIERS = ['regular', 'non_regular']

export function unitAgorot(value) {
  return Math.round((Number(value) + Number.EPSILON * Number(value)) * 100)
}

export function lessonTotalAgorot(lessons, prices) {
  return DURATIONS.reduce((total, duration) => total + lessons[duration] * unitAgorot(prices[duration]), 0)
}

export function normalizeLegacyPrices(doc) {
  const changes = []
  function normalize(node, path) {
    if (node && typeof node === 'object' && !Array.isArray(node)) {
      return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, normalize(value, [...path, key])]))
    }
    if (!['number', 'string'].includes(typeof node) || node === '' || !Number.isFinite(Number(node))) return node
    const value = unitAgorot(node) / 100
    if (Math.abs(value - Number(node)) < 1e-9) return node
    changes.push({ path, from: Number(node), to: value })
    return value
  }
  const copy = { ...doc }
  for (const key of ['default_prices', 'custom_prices']) {
    if (doc?.[key] != null) copy[key] = normalize(doc[key], [key])
  }
  return { doc: copy, changes }
}
