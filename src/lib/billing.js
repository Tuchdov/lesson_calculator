import { COPY } from './copy.js'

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
  if (student.pending?.length) return COPY.billing.checkPayment
  if (student.hold) return COPY.billing.check
  if (!student.invoices.length) return COPY.billing.notBilled
  if (!student.remainingAgorot) return 'Paid'
  if (student.paidAgorot > 0) return 'Partially paid'
  return 'Unpaid'
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
// The month an opening balance is saved under (before every real month).
const OPENING_MONTH = '0001-01'

/**
 * "2026-11" as "November 2026".
 * @param {string} month Month key.
 * @returns {string} The month's name and year.
 */
export function monthLabel(month) {
  const [year, mm] = month.split('-')
  return `${MONTH_NAMES[Number(mm) - 1]} ${year}`
}

/**
 * The month before a month key.
 * @param {string} month Month key.
 * @returns {string} The previous month key.
 */
export function previousMonth(month) {
  const [year, mm] = month.split('-').map(Number)
  return mm === 1 ? `${year - 1}-12` : `${year}-${String(mm - 1).padStart(2, '0')}`
}

/**
 * The earliest month before `month` with an unpaid invoice, as the Overdue
 * detail says it: "Oct" in the same year, "Oct 2025" otherwise.
 * @param {object} student The billing view's student.
 * @param {string} month The month shown.
 * @returns {string} The detail line.
 */
function overdueDetail(student, month) {
  const earliest = student.invoices
    .filter(i => i.month < month && i.chargeAgorot - (i.paidAgorot ?? 0) > 0)
    .map(i => i.month)
    .sort()[0]
  if (!earliest || earliest === OPENING_MONTH) return COPY.detail.openingBalance
  const short = MONTH_NAMES[Number(earliest.slice(5)) - 1].slice(0, 3)
  return COPY.detail.since(earliest.slice(0, 4) === month.slice(0, 4) ? short : `${short} ${earliest.slice(0, 4)}`)
}

/**
 * Where a student stands for the Payments page. Status is one of check,
 * overdue, waiting, paid, not_billed, or inactive (not listed): a balance from
 * an earlier month is overdue straight away (no grace period).
 * @param {object} student The billing view's student.
 * @param {string} month The month shown.
 * @returns {{ status: string, detail: string }} The status and its detail line.
 */
export function paymentStatus(student, month) {
  if (student.pending?.length) return { status: 'check', detail: COPY.detail.reported }
  if (student.legacy?.length) return { status: 'check', detail: COPY.detail.oldLink }
  if (student.reviewRequests?.length) return { status: 'check', detail: COPY.detail.linkReview }
  if (student.hold) return { status: 'check', detail: COPY.detail.onHold }
  if (student.request?.state && student.request.state !== 'ready') return { status: 'check', detail: COPY.detail.linkReview }
  const current = student.invoices.find(i => i.month === month)
  if (student.remainingAgorot > 0) {
    if (student.priorAgorot > 0) return { status: 'overdue', detail: overdueDetail(student, month) }
    if (current?.paidAgorot > 0) return { status: 'waiting', detail: COPY.detail.partPaid(formatShekels(current.paidAgorot), formatShekels(student.remainingAgorot)) }
    return { status: 'waiting', detail: student.request?.link ? COPY.detail.linkReady : COPY.detail.noLink }
  }
  if (current) {
    const latest = student.payments?.find(p => p.netAgorot > 0)
    return { status: 'paid', detail: latest ? COPY.detail.paidBy(COPY.source[latest.source] ?? latest.source) : COPY.detail.nothingOwed }
  }
  return { status: student.invoices.length ? 'not_billed' : 'inactive', detail: '' }
}

/**
 * Agorot as shekels without needless decimals: "600", "600.50".
 * @param {number} agorot The amount.
 * @returns {string} The amount in shekels.
 */
export function formatShekels(agorot) {
  return agorot % 100 ? formatMoney(agorot) : (agorot / 100).toLocaleString('en-US')
}

// Payments page order: who needs something first, then the settled.
export const STATUS_ORDER = ['overdue', 'check', 'waiting', 'paid', 'not_billed']
export const NEEDS_ACTION = new Set(['overdue', 'check', 'waiting'])

/**
 * The Payments page's figures and rows for a month: every listed student with
 * their status, ordered overdue, check, waiting, paid, not billed (largest
 * balance first within each), the total outstanding, counts per status, and
 * how many students billed last month have no invoice this month yet.
 * @param {object[]} students The billing view's students.
 * @param {string} month The month shown.
 * @returns {{ rows: object[], outstandingAgorot: number, counts: object, unbilled: number }} The summary.
 */
export function summarizePayments(students, month) {
  const counts = Object.fromEntries(STATUS_ORDER.map(status => [status, 0]))
  const previous = previousMonth(month)
  let outstandingAgorot = 0
  let unbilled = 0
  const rows = []
  for (const student of students ?? []) {
    outstandingAgorot += Math.max(0, student.remainingAgorot)
    const billedNow = student.invoices.some(i => i.month === month)
    if (!billedNow && student.invoices.some(i => i.month === previous)) unbilled++
    const { status, detail } = paymentStatus(student, month)
    if (status === 'inactive') continue
    counts[status]++
    rows.push({ student, status, detail })
  }
  rows.sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status)
    || b.student.remainingAgorot - a.student.remainingAgorot
    || a.student.name.localeCompare(b.student.name, 'he'))
  return { rows, outstandingAgorot, counts, unbilled }
}

/**
 * How many billing notices wait on the teacher: unmatched Grow reports (one
 * notice however many), Make acknowledgements to check, and unreviewed old
 * payment links.
 * @param {object | null} data The billing view.
 * @returns {number} The count.
 */
export function attentionCount(data) {
  if (!data) return 0
  return (data.unmatchedReports ? 1 : 0)
    + (data.integrationNotices?.length ?? 0)
    + (data.students ?? []).reduce((n, s) => n + (s.legacy?.length ?? 0), 0)
}
