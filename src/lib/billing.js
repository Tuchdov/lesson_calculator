/**
 * Whether a value is a "YYYY-MM" billing month.
 * @param {*} month The month.
 * @returns {boolean} Whether it is valid.
 */
export function validateMonth(month) {
  return typeof month === 'string' && /^(20\d{2})-(0[1-9]|1[0-2])$/.test(month)
}

/**
 * Shekels typed or stored with at most two decimals, as whole agorot.
 * @param {number | string} value The amount in shekels.
 * @returns {number} Agorot; throws for more decimals or too large an amount.
 */
export function toAgorot(value) {
  const text = String(value).trim()
  if (!/^\d+(\.\d{1,2})?$/.test(text)) throw new Error('Enter an amount with at most two decimal places.')
  const amount = Math.round(Number(text) * 100)
  if (!Number.isSafeInteger(amount) || amount > 100_000_000) throw new Error('Amount is too large.')
  return amount
}

/**
 * Agorot as shekels with two decimals.
 * @param {number} agorot The amount.
 * @returns {string} e.g. "250.00".
 */
export function formatMoney(agorot) {
  return (agorot / 100).toFixed(2)
}

/**
 * A calendar name as the ledger matches it: NFC, trimmed, single spaces.
 * @param {*} name The name.
 * @returns {string} The normalized name, or "".
 */
export function normalizeAlias(name) {
  return typeof name === 'string' ? name.normalize('NFC').trim().replace(/\s+/g, ' ') : ''
}

/**
 * A student's payment status as the table shows it.
 * @param {object | null} student The billing view's student.
 * @returns {string} The status label.
 */
export function billingStatus(student) {
  if (!student) return 'Status unavailable'
  if (student.pending?.length) return 'Payment reported — verify'
  if (student.hold) return 'Needs review'
  if (!student.invoices.length) return 'Not saved'
  if (!student.remainingAgorot) return 'Paid'
  if (student.paidAgorot > 0) return 'Partially paid'
  return 'Unpaid'
}
