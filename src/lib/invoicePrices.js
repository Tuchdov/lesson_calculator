import { record } from './settingsEdits.js'
export const DURATIONS = ['60', '45', '30']
export const PRICE_TIERS = ['regular', 'non_regular']

export function unitAgorot(value) {
  return Math.round((Number(value) + Number.EPSILON * Number(value)) * 100)
}

export function lessonTotalAgorot(lessons, prices) {
  return DURATIONS.reduce((total, duration) => total + lessons[duration] * unitAgorot(prices[duration]), 0)
}

/**
 * A stored price as a number: a number or numeric string, NaN otherwise (a
 * cleared '' or null is no price at all, not 0).
 * @param {*} node A price-table leaf.
 * @returns {number} The price, or NaN.
 */
function priceValue(node) {
  return (typeof node === 'number' || (typeof node === 'string' && node.trim() !== '')) && Number.isFinite(Number(node)) ? Number(node) : NaN
}

export function normalizeLegacyPrices(doc) {
  const changes = []
  function normalize(node, path) {
    if (node && typeof node === 'object' && !Array.isArray(node)) {
      return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, normalize(value, [...path, key])]))
    }
    if (Number.isNaN(priceValue(node))) return node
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

/**
 * normalizeLegacyPrices(), plus the account-level price_review that blocks
 * invoices until the teacher acknowledges the rounding. Each change keeps
 * its earlier price as `from`.
 * @param {object} doc A settings document.
 * @returns {{doc: object, changes: object[]}} The rounded document (with
 *   price_review when anything was rounded) and the changes.
 */
export function reviewLegacyPrices(doc) {
  const normalized = normalizeLegacyPrices(doc)
  if (normalized.changes.length) normalized.doc.price_review = { changes: normalized.changes, reviewed: false }
  return normalized
}

/**
 * The roundings a copy's unreviewed price_review adds over a saved copy: the
 * copy holds the rounded price and the saved copy doesn't yet. Shared by the
 * server (which stores them) and the browser (which shows them while queued).
 * @param {object} doc A settings copy.
 * @param {object|null} savedDoc The saved copy it would replace.
 * @returns {object[]} The added changes.
 */
export function addedPriceChanges(doc, savedDoc) {
  const review = doc?.price_review
  if (!record(review) || review.reviewed || !Array.isArray(review.changes)) return []
  const price = (node, path) => priceValue(path.reduce((parent, key) => parent?.[key], node))
  return review.changes.filter(change => price(doc, change.path) === change.to && price(savedDoc, change.path) !== change.to)
}

/**
 * The price tables as they were before a review's rounding: each changed
 * price back at its `from` value.
 * @param {{changes: object[]}} review A price_review.
 * @param {object} doc default_prices and custom_prices now.
 * @returns {{default_prices: *, custom_prices: *}} The earlier tables.
 */
export function pricesBeforeReview(review, doc) {
  const from = new Map(review.changes.map(change => [JSON.stringify(change.path), change.from]))
  const restore = (node, path) => record(node)
    ? Object.fromEntries(Object.entries(node).map(([key, value]) => [key, restore(value, [...path, key])]))
    : from.get(JSON.stringify(path)) ?? node
  return { default_prices: restore(doc.default_prices, ['default_prices']), custom_prices: restore(doc.custom_prices, ['custom_prices']) }
}
