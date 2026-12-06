import { sha256Hex } from './userSettings.js'
import { monthNameFromKey } from './whatsapp.js'
import { normalizeStudentName } from './calendarPayments.js'

const LINKS_KEY_PREFIX = 'vocalCalc:paymentLinks:'
const OVERRIDES_KEY_PREFIX = 'vocalCalc:amountOverrides:'
const REVIEW_KEY_PREFIX = 'vocalCalc:reviewResolutions:'
const TIER_KEY_PREFIX = 'vocalCalc:tierOverrides:'
const LESSON_OVERRIDES_KEY_PREFIX = 'vocalCalc:lessonOverrides:'
const EXCLUDED_KEY_PREFIX = 'vocalCalc:excludedStudents:'

/**
 * One invoice = one student for one month. Both the link store and the
 * amount-override store are keyed this way so neither carries a value into a
 * different month for the same student.
 * @param {string} month Month key of the invoice.
 * @param {string} student Student key.
 * @returns {string} "{month}:{student}".
 */
export function invoiceKey(month, student) {
  return `${month}:${student}`
}

/**
 * A row is keyed by the student's canonical saved name, which can change when
 * saved spellings change (calendarPayments.js resolveSavedStudent). So a
 * per-invoice record may sit under the row's own key, one of its other
 * spellings, or a name from an older parse that normalizes the same way.
 * Returns every name the month's record is stored under, the row's own key
 * first, so a reset can clear all of them. A row whose spellings conflict owns
 * only its own key. `suffix` addresses sub-records (review answers).
 * @param {object} record A per-invoice store, keyed `{month}:{student}`.
 * @param {string} month Month key of the invoice.
 * @param {object} row A calculated student row.
 * @param {string} [suffix] Sub-record suffix, e.g. `:{itemId}` for review
 *   answers.
 * @returns {string[]} Names with a record this month, the row's own first.
 */
export function invoiceRecordNames(record, month, row, suffix = '') {
  if (!record) return []
  const has = name => record[invoiceKey(month, name) + suffix] != null
  if (row.name_conflicts?.length) return has(row.student) ? [row.student] : []
  const names = [row.student, ...(row.aliases ?? [])].filter(has)
  const base = normalizeStudentName(row.student)
  for (const entry of monthEntries(record, month, suffix)) {
    if (entry.base === base && !names.includes(entry.name)) names.push(entry.name)
  }
  return names
}

// The names a month's record is stored under, with their normalized form.
// Every row asks for this on every render, and each save produces a new
// record object (withRecord), so the scan is kept per record object.
const entriesCache = new WeakMap()
/**
 * The names a month's record is stored under, cached per record object (see
 * entriesCache above).
 * @param {object} record A per-invoice store, keyed `{month}:{student}`.
 * @param {string} month Month key of the invoice.
 * @param {string} suffix Sub-record suffix.
 * @returns {Array<{name: string, base: string}>} Stored names and their
 *   normalized form.
 */
function monthEntries(record, month, suffix) {
  let byMonth = entriesCache.get(record)
  if (!byMonth) entriesCache.set(record, byMonth = new Map())
  const id = `${month}\u0000${suffix}`
  let entries = byMonth.get(id)
  if (!entries) {
    entries = []
    const prefix = `${month}:`
    for (const [key, value] of Object.entries(record)) {
      if (value == null || !key.startsWith(prefix) || !key.endsWith(suffix)) continue
      const name = key.slice(prefix.length, key.length - suffix.length)
      if (name) entries.push({ name, base: normalizeStudentName(name) })
    }
    byMonth.set(id, entries)
  }
  return entries
}

/**
 * The name the row's record for the month is stored under (its own key first).
 * @param {object} record A per-invoice store, keyed `{month}:{student}`.
 * @param {string} month Month key of the invoice.
 * @param {object} row A calculated student row.
 * @param {string} [suffix] Sub-record suffix, e.g. `:{itemId}` for review
 *   answers.
 * @returns {string | null} The name, or null when there is no record.
 */
export function invoiceRecordName(record, month, row, suffix = '') {
  return invoiceRecordNames(record, month, row, suffix)[0] ?? null
}

/**
 * The row's record for the month, under whichever spelling holds it.
 * @param {object} record A per-invoice store, keyed `{month}:{student}`.
 * @param {string} month Month key of the invoice.
 * @param {object} row A calculated student row.
 * @param {string} [suffix] Sub-record suffix, e.g. `:{itemId}` for review
 *   answers.
 * @returns {* | null} The stored value, or null.
 */
export function invoiceRecord(record, month, row, suffix = '') {
  const name = invoiceRecordName(record, month, row, suffix)
  return name == null ? null : record[invoiceKey(month, name) + suffix]
}

// --- Phone ------------------------------------------------------------

/**
 * "050-1234567" / "050 1234567" → "0501234567", the format Grow's Phone field
 * expects. Phone is persisted raw with dashes (EditableTable.jsx), unlike
 * formatPhoneForWhatsApp which needs the 972-prefixed form.
 * @param {string} phone Phone as saved.
 * @returns {string} Digits only.
 */
export function normalizePhoneForGrow(phone) {
  return (phone ?? '').replace(/\D/g, '')
}

// --- Full name ----------------------------------------------------------

/**
 * Grow's Full Name field requires a first and last name, each 2+ characters.
 * normalizeStudentName (calendarPayments.js) can return a single word, which
 * Grow rejects — this flags that case before a send is attempted.
 * @param {string} name The payer name.
 * @returns {boolean} Whether Grow will accept it.
 */
export function hasFullName(name) {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean)
  return parts.length >= 2 && parts.every(p => p.length >= 2)
}

// --- Amount --------------------------------------------------------------

/**
 * Whether an amount can be billed: a finite number above 0.
 * @param {*} amount The amount due.
 * @returns {boolean} Whether it is valid.
 */
export function isValidAmount(amount) {
  return typeof amount === 'number' && Number.isFinite(amount) && amount > 0
}

/**
 * A minted link belongs to the amount it was minted for (decision 6). Amounts
 * are compared in agorot (cents) to avoid floating-point drift on repeated
 * rounding.
 * @param {number} storedAmount Amount the link was minted for.
 * @param {number} currentAmount Amount due now.
 * @returns {boolean} Whether they differ.
 */
export function amountChanged(storedAmount, currentAmount) {
  return Math.round(storedAmount * 100) !== Math.round(currentAmount * 100)
}

// The evidence a payment marked paid on the Payments page is recorded with:
// the teacher saw the money herself, and the ledger needs at least 5 characters.
export const MARK_PAID_EVIDENCE = 'Marked paid on Payments page'

// --- Make payment profile ------------------------------------------------------

// What the Make scenario's Router treats as the default route; the server
// (paymentLinkService.js) sends it when a student has no profile.
export const DEFAULT_PAYMENT_PROFILE = 'standard'
// The Router's routes, offered on the Custom Prices page. Make sends anything
// other than 'extended' (any case) to the standard route; the labels mirror the
// Grow methods each route's module is set up with in Make.
export const PAYMENT_PROFILES = [
  { id: DEFAULT_PAYMENT_PROFILE, label: 'Standard: card, Apple Pay, Google Pay, bank transfer' },
  { id: 'extended', label: 'Extended: all methods, including Bit and Paybox' },
]
// Grow's product line; the server rejects longer rendered invoice text.
export const MAX_INVOICE_DESCRIPTION = 200

// Profile names are what the Router matches on, so they stay short single
// tokens (Hebrew allowed). Checked on the Custom Prices page and the server.
const PAYMENT_PROFILE_PATTERN = /^[\p{L}\p{N}_-]{1,40}$/u

/**
 * Whether a payment profile name is a short single token the Make Router can
 * match.
 * @param {string} profile The profile name.
 * @returns {boolean} Whether it is valid.
 */
export function isValidPaymentProfile(profile) {
  return PAYMENT_PROFILE_PATTERN.test(profile)
}

// --- Grow payment description ---------------------------------------------

/**
 * A short Hebrew description naming the month, shown on Grow's payment page. A
 * per-student template (e.g. "ייעוץ קולי - {student} - {month}") replaces the
 * default wording; it is collapsed to one line for Grow's field.
 * @param {string} studentName The student, for {student}.
 * @param {string} monthStr Month key.
 * @param {string} [template] Per-student template.
 * @param {number} [numberOfLessons] Billed lesson count, for {lessons}.
 * @returns {string} The one-line description.
 */
export function buildGrowDescription(studentName, monthStr, template, numberOfLessons) {
  const monthName = monthNameFromKey(monthStr)
  if (!template) return `תשלום עבור שיעורי שירה - ${studentName} - ${monthName}`
  // One pass, so a name that itself contains "{month}" is not substituted again.
  const values = { student: studentName ?? '', month: monthName ?? '', lessons: String(numberOfLessons ?? '') }
  return template
    .replace(/\{(student|month|lessons)\}/g, (_, token) => values[token])
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * The invoice text a student's link is minted with: their own text, else the
 * Settings default, else '' (the server's built-in wording).
 * @param {object} details The student's saved details.
 * @param {string} defaultTemplate The Settings default.
 * @returns {string} The template, or "".
 */
export function invoiceTemplateFor(details, defaultTemplate) {
  return details?.invoice_description?.trim() || defaultTemplate?.trim() || ''
}

// Month names don't depend on the year, so any year lists the 12 of them.
const ALL_MONTHS = Array.from({ length: 12 }, (_, i) => `2000-${String(i + 1).padStart(2, '0')}`)

/**
 * The server checks the rendered text, so a template only fits Grow's field if
 * it fits in the month with the longest name.
 * @param {string} studentName The student.
 * @param {string} template The invoice template.
 * @param {number} [numberOfLessons=4] Sample count for Settings validation.
 * @returns {boolean} Whether it fits every month.
 */
export function fitsInvoiceLimit(studentName, template, numberOfLessons = 4) {
  return ALL_MONTHS.every(m => buildGrowDescription(studentName, m, template, numberOfLessons).length <= MAX_INVOICE_DESCRIPTION)
}

// --- Shared hashed-record storage ------------------------------------------
// Both stores below are "prefix + sha256Hex(email) -> JSON blob", the same
// shape as userSettings.js. Reads are a plain parse; writes go through
// withRecord, which chains all writes to the same key on one promise per
// key so concurrent callers (e.g. "Prepare all links" minting 6 links at
// once) can't interleave a read-modify-write and silently drop each other's
// entry — the earlier per-call read-modify-write did exactly that under
// real concurrency, not just on a crash.

const writeQueues = new Map()

/**
 * Parses a stored record; missing or corrupt data reads as empty.
 * @param {string} key Storage key.
 * @param {Storage} storage Where it is stored.
 * @returns {object} The record.
 */
function readRecord(key, storage) {
  const raw = storage.getItem(key)
  if (!raw) return {}
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

/**
 * Whether two stored entries are the same (as read back from storage).
 * @param {*} a One entry.
 * @param {*} b The other.
 * @returns {boolean} Whether they match.
 */
function sameRecord(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * Queues a read-modify-write of one stored record (see the section comment
 * above).
 * @param {string} key Storage key.
 * @param {Storage} storage Where it is stored.
 * @param {Function} mutate Changes the record in place.
 * @returns {Promise<object>} The record after the change.
 */
function withRecord(key, storage, mutate) {
  const write = () => {
    const all = readRecord(key, storage)
    mutate(all)
    storage.setItem(key, JSON.stringify(all))
    return all
  }
  const queued = (writeQueues.get(key) ?? Promise.resolve()).then(() =>
    globalThis.navigator?.locks ? globalThis.navigator.locks.request(key, write) : write())
  // Swallow so a failed write doesn't permanently wedge the queue for this
  // key; the caller still sees the rejection via the returned `queued`.
  writeQueues.set(key, queued.catch(() => {}))
  return queued
}

// --- Payment link store ---------------------------------------------------
// vocalCalc:paymentLinks:<hash>, NOT in the settings blob (decision 4).
// Written per link as it arrives so an interrupted "prepare all" run keeps
// every link that already landed.

/**
 * Load every saved payment link for an account.
 * @param {string} email The signed-in user's email, hashed into the storage
 *   key.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} Links keyed by `{month}:{student}`.
 */
export async function loadPaymentLinks(email, storage = globalThis.localStorage) {
  const key = LINKS_KEY_PREFIX + await sha256Hex(email)
  return withRecord(key, storage, (all) => {
    const now = new Date()
    const cutoff = now.getFullYear() * 12 + now.getMonth() - 5
    for (const invoice of Object.keys(all)) {
      const match = /^(\d{4})-(\d{2}):/.exec(invoice)
      if (match && Number(match[2]) >= 1 && Number(match[2]) <= 12 && Number(match[1]) * 12 + Number(match[2]) - 1 < cutoff) delete all[invoice]
    }
  })
}

export async function pruneImportedPaymentLinks(email, imported, storage = globalThis.localStorage) {
  const now = new Date()
  const cutoff = now.getFullYear() * 12 + now.getMonth() - 5
  return removeStoredLinks(email, imported, storage, (invoice, stored, record) => {
    const [year, month] = invoice.slice(0, 7).split('-').map(Number)
    return year * 12 + month - 1 < cutoff && stored?.link === record.link && stored?.amount === record.amount
  })
}

/**
 * Deletes the given stored links that `matches` accepts.
 * @param {string} email The signed-in user's email, hashed into the storage key.
 * @param {object} links Links keyed by `{month}:{student}`.
 * @param {Storage} storage The store.
 * @param {Function} matches (invoice, stored, given) => whether to delete.
 * @returns {Promise<object>} All links after the change.
 */
async function removeStoredLinks(email, links, storage, matches) {
  const key = LINKS_KEY_PREFIX + await sha256Hex(email)
  return withRecord(key, storage, all => {
    for (const [invoice, record] of Object.entries(links)) {
      if (Object.hasOwn(all, invoice) && matches(invoice, all[invoice], record)) delete all[invoice]
    }
  })
}

/**
 * Removes stored links the billing server can never import, once the teacher
 * dismissed the warning about them.
 * @param {string} email The signed-in user's email, hashed into the storage key.
 * @param {object} links The links to remove, keyed by `{month}:{student}`.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} All links after the change.
 */
export async function removeUnimportableLinks(email, links, storage = globalThis.localStorage) {
  // Skipped entries may be corrupt objects, so compare their JSON.
  return removeStoredLinks(email, links, storage, (_invoice, stored, record) => JSON.stringify(stored) === JSON.stringify(record))
}

export function usableBillingLink(request, inputs) {
  return request?.reusable && request.link && request.inputs && request.inputs === inputs ? request.link : null
}

/**
 * Migration reads without pruning or deleting the original browser records
 * (useBilling.js imports them into the ledger).
 * @param {string} email The signed-in user's email, hashed into the storage
 *   key.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} Links keyed by `{month}:{student}`.
 */
export async function loadLegacyPaymentLinks(email, storage = globalThis.localStorage) {
  const raw = storage.getItem(LINKS_KEY_PREFIX + await sha256Hex(email))
  if (raw === null) return {}
  const value = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Historical link storage is unreadable.')
  return value
}

/**
 * `inputs` is linkInputs() for what the link was minted with, so a later change
 * to the payer, phone, profile or invoice text makes it stale.
 * @param {string} email The signed-in user's email, hashed into the storage
 *   key.
 * @param {string} month Month key of the invoice.
 * @param {string} student Student name the record is saved under.
 * @param {string} link The payment link.
 * @param {number} amount Amount it was minted for.
 * @param {string} [inputs] linkInputs() fingerprint.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} All links after the change.
 */
export async function savePaymentLink(email, month, student, link, amount, inputs, storage = globalThis.localStorage) {
  const key = LINKS_KEY_PREFIX + await sha256Hex(email)
  return withRecord(key, storage, (all) => {
    all[invoiceKey(month, student)] = inputs ? { link, amount, inputs } : { link, amount }
  })
}

/**
 * Everything besides the amount that shapes a minted link. Blank optional
 * fields are dropped, so a link from before fingerprints existed (minted with
 * the defaults) still matches a student who uses the defaults.
 * @param {object} fields payerName, phone, lessonStudent, paymentProfile and
 *   invoiceDescription and numberOfLessons.
 * @returns {string} A JSON fingerprint.
 */
export function linkInputs({ payerName, phone, lessonStudent, paymentProfile, invoiceDescription, numberOfLessons }) {
  const fields = {
    payer: (payerName ?? '').trim(),
    phone: normalizePhoneForGrow(phone),
    student: (lessonStudent ?? '').trim(),
    profile: (paymentProfile ?? '').trim(),
    invoice: (invoiceDescription ?? '').trim(),
  }
  if (!fields.profile || fields.profile === DEFAULT_PAYMENT_PROFILE) delete fields.profile
  if (!fields.invoice) delete fields.invoice
  if (fields.invoice?.includes('{lessons}')) fields.lessons = numberOfLessons
  return JSON.stringify(fields)
}

/**
 * A stored link is reusable only if it was minted for the amount currently due
 * (decision 5) and with the same payer, phone, profile and invoice text
 * (including any lesson count in that text). Looked
 * up under every spelling of the row's student (invoiceRecord). A link saved
 * before fingerprints existed stays usable while the student still uses the
 * default profile and invoice text. Its payer is unknown (main minted it with
 * the saved full name, else the student), and treating that as stale would mint
 * a second live link for an invoice that may already be sent.
 * @param {object | null} entry The saved link.
 * @param {number} currentAmount Amount due now.
 * @param {string} [currentInputs] linkInputs() for the row now.
 * @returns {boolean} Whether the link can be sent.
 */
export function isEntryUsable(entry, currentAmount, currentInputs) {
  if (!entry || amountChanged(entry.amount, currentAmount)) return false
  if (!currentInputs) return true
  if (entry.inputs) return entry.inputs === currentInputs
  const { profile, invoice } = JSON.parse(currentInputs)
  return !profile && !invoice
}

/**
 * Whether the row's saved link for the month can be sent as is (isEntryUsable).
 * @param {object} links Saved links.
 * @param {string} month Month key of the invoice.
 * @param {object} row A calculated student row.
 * @param {number} currentAmount Amount due now.
 * @param {string} [currentInputs] linkInputs() for the row now.
 * @returns {boolean} Whether the link can be sent.
 */
export function isLinkUsable(links, month, row, currentAmount, currentInputs) {
  return isEntryUsable(invoiceRecord(links, month, row), currentAmount, currentInputs)
}

// --- Amount override store -------------------------------------------------
// vocalCalc:amountOverrides:<hash>, keyed by {month}:{student} (decision 6).
// Lives outside customer_details, which has no month dimension and would
// carry a one-off adjustment into every later month.

/**
 * Load every saved amount override for an account.
 * @param {string} email The signed-in user's email, hashed into the storage
 *   key.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} Amounts keyed by `{month}:{student}`.
 */
export async function loadAmountOverrides(email, storage = globalThis.localStorage) {
  const key = OVERRIDES_KEY_PREFIX + await sha256Hex(email)
  return readRecord(key, storage)
}

/**
 * Passing amount = null clears the override for that invoice (reset to the
 * calculated amount).
 * @param {string} email The signed-in user's email, hashed into the storage
 *   key.
 * @param {string} month Month key of the invoice.
 * @param {string} student Student name the record is saved under.
 * @param {number | null} amount The amount due, or null to clear.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} All overrides after the change.
 */
export async function saveAmountOverride(email, month, student, amount, storage = globalThis.localStorage) {
  const key = OVERRIDES_KEY_PREFIX + await sha256Hex(email)
  return withRecord(key, storage, (all) => {
    const k = invoiceKey(month, student)
    if (amount == null) delete all[k]
    else all[k] = amount
  })
}

// --- Review resolution store ------------------------------------------------
// vocalCalc:reviewResolutions:<hash>, keyed by {month}:{student}:{eventId}
// (rowPricing.js reviewKey). Value is { mode: 'prorata' | 'base' | 'fixed' |
// 'free', amount? }; null clears it.

/**
 * Load every saved review answer for an account.
 * @param {string} email The signed-in user's email, hashed into the storage
 *   key.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} Answers keyed by `{month}:{student}:{eventId}`.
 */
export async function loadReviewResolutions(email, storage = globalThis.localStorage) {
  const key = REVIEW_KEY_PREFIX + await sha256Hex(email)
  return readRecord(key, storage)
}

/**
 * Save, or clear with null, the answer for one review item.
 * @param {string} email The signed-in user's email, hashed into the storage
 *   key.
 * @param {string} itemKey rowPricing.js reviewKey.
 * @param {object | null} resolution {mode, amount?}, or null.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} All answers after the change.
 */
export async function saveReviewResolution(email, itemKey, resolution, storage = globalThis.localStorage) {
  const key = REVIEW_KEY_PREFIX + await sha256Hex(email)
  return withRecord(key, storage, (all) => {
    if (resolution == null) delete all[itemKey]
    else all[itemKey] = resolution
  })
}

// --- Price tier override store ----------------------------------------------
// vocalCalc:tierOverrides:<hash>, keyed by {month}:{student}. Value is the
// tier the teacher chose for that invoice ('regular' = discounted price),
// e.g. a discount granted although the student didn't qualify this month.
// Per month like the amount overrides, so it never carries into a later one.

/**
 * Load every saved price-tier choice for an account.
 * @param {string} email The signed-in user's email, hashed into the storage
 *   key.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} Tiers keyed by `{month}:{student}`.
 */
export async function loadTierOverrides(email, storage = globalThis.localStorage) {
  const key = TIER_KEY_PREFIX + await sha256Hex(email)
  return readRecord(key, storage)
}

/**
 * Passing tier = null clears the override (back to the calculated tier).
 * @param {string} email The signed-in user's email, hashed into the storage
 *   key.
 * @param {string} month Month key of the invoice.
 * @param {string} student Student name the record is saved under.
 * @param {string | null} tier "regular", or null to clear.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} All tier choices after the change.
 */
export async function saveTierOverride(email, month, student, tier, storage = globalThis.localStorage) {
  const key = TIER_KEY_PREFIX + await sha256Hex(email)
  return withRecord(key, storage, (all) => {
    const k = invoiceKey(month, student)
    if (tier == null) delete all[k]
    else all[k] = tier
  })
}

// --- Lesson count override store --------------------------------------------
// vocalCalc:lessonOverrides:<hash>, keyed by {month}:{student} like the amount
// overrides. Value is { '60': n, '45': n, '30': n }, the counts that replace
// the calendar's for that invoice (rowPricing.js applyLessonOverride); null
// clears it.

/**
 * Load every saved lesson-count override for an account.
 * @param {string} email The signed-in user's email, hashed into the storage key.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<Record<string, { '60': number, '45': number, '30': number }>>}
 *   Overrides keyed by `{month}:{student}`.
 */
export async function loadLessonOverrides(email, storage = globalThis.localStorage) {
  const key = LESSON_OVERRIDES_KEY_PREFIX + await sha256Hex(email)
  return readRecord(key, storage)
}

/**
 * Save, or clear, the lesson counts for one student's invoice in a month.
 * @param {string} email The signed-in user's email, hashed into the storage key.
 * @param {string} month Month key of the invoice.
 * @param {string} student Student name the override is saved under.
 * @param {{ '60': number, '45': number, '30': number } | null} counts The
 *   replacement counts, or null/undefined to remove the override.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<Record<string, object>>} All overrides after the change.
 */
export async function saveLessonOverride(email, month, student, counts, storage = globalThis.localStorage) {
  const key = LESSON_OVERRIDES_KEY_PREFIX + await sha256Hex(email)
  return withRecord(key, storage, (all) => {
    const k = invoiceKey(month, student)
    if (counts == null) delete all[k]
    else all[k] = counts
  })
}

// --- Excluded student store --------------------------------------------------
// vocalCalc:excludedStudents:<hash>, keyed by {month}:{student}. A student
// left out of one month's invoices (table, total, CSV, Prepare all) without
// touching anything saved for them; true excludes, null restores.

/**
 * Load every student left out of a month, for an account.
 * @param {string} email The signed-in user's email, hashed into the storage
 *   key.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} true keyed by `{month}:{student}`.
 */
export async function loadExcludedStudents(email, storage = globalThis.localStorage) {
  const key = EXCLUDED_KEY_PREFIX + await sha256Hex(email)
  return readRecord(key, storage)
}

/**
 * Leave a student out of a month, or (excluded false) bring them back.
 * @param {string} email The signed-in user's email, hashed into the storage
 *   key.
 * @param {string} month Month key of the invoice.
 * @param {string} student Student name the record is saved under.
 * @param {boolean} excluded Whether to leave them out.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} All exclusions after the change.
 */
export async function saveExcludedStudent(email, month, student, excluded, storage = globalThis.localStorage) {
  const key = EXCLUDED_KEY_PREFIX + await sha256Hex(email)
  return withRecord(key, storage, (all) => {
    const k = invoiceKey(month, student)
    if (!excluded) delete all[k]
    else all[k] = true
  })
}

// --- Per-month choices in the database ---------------------------------------
// The five stores above are the teacher's per-month choices. The database
// (settingsRepository.js) keeps them as {month, kind, key, value} rows; the
// app keeps reading them as maps keyed `{month}:{student}` (review answers:
// `{month}:{student}:{itemId}`), and the stores above become the offline cache.

/**
 * Each choice kind and the store it is cached in.
 */
export const CHOICE_STORES = {
  amount: OVERRIDES_KEY_PREFIX,
  lesson: LESSON_OVERRIDES_KEY_PREFIX,
  tier: TIER_KEY_PREFIX,
  review: REVIEW_KEY_PREFIX,
  excluded: EXCLUDED_KEY_PREFIX,
}

/**
 * Database rows as the maps the app reads, one per kind.
 * @param {object[]} choices {month, kind, key, value} rows.
 * @returns {Record<string, object>} Maps keyed by kind, e.g. `amount`.
 */
export function choicesToMaps(choices) {
  const maps = Object.fromEntries(Object.keys(CHOICE_STORES).map(kind => [kind, {}]))
  for (const { month, kind, key, value } of choices ?? []) {
    if (!Object.hasOwn(maps, kind)) continue
    if (value === null) delete maps[kind][`${month}:${key}`]
    else maps[kind][`${month}:${key}`] = value
  }
  return maps
}

/**
 * The app's maps as database rows. Entries whose key doesn't start with a
 * "YYYY-MM:" month are skipped, since they could never apply to an invoice.
 * @param {Record<string, object>} maps Maps keyed by kind (choicesToMaps).
 * @returns {object[]} {month, kind, key, value} rows.
 */
export function mapsToChoices(maps) {
  const rows = []
  for (const kind of Object.keys(CHOICE_STORES)) {
    for (const [mapKey, value] of Object.entries(maps?.[kind] ?? {})) {
      const match = /^(\d{4}-(?:0[1-9]|1[0-2])):(.+)$/.exec(mapKey)
      if (match && value != null) rows.push({ month: match[1], kind, key: match[2], value })
    }
  }
  return rows
}

/**
 * Everything this browser has cached for the account, as maps by kind.
 * @param {string} email The signed-in user's email, hashed into the storage
 *   keys.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<Record<string, object>>} Maps keyed by kind.
 */
export async function loadLocalChoices(email, storage = globalThis.localStorage) {
  const hash = await sha256Hex(email)
  return Object.fromEntries(Object.entries(CHOICE_STORES).map(([kind, prefix]) => [kind, readRecord(prefix + hash, storage)]))
}

/**
 * Replaces this browser's cached choices with the saved ones, through the
 * same write queue as single saves so a save in flight isn't lost.
 * @param {string} email The signed-in user's email, hashed into the storage
 *   keys.
 * @param {Record<string, object>} maps Maps keyed by kind.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<void>}
 */
export async function cacheChoices(email, maps, storage = globalThis.localStorage) {
  const hash = await sha256Hex(email)
  await Promise.all(Object.entries(CHOICE_STORES).map(([kind, prefix]) => withRecord(prefix + hash, storage, all => {
    for (const key of Object.keys(all)) delete all[key]
    Object.assign(all, maps[kind] ?? {})
  })))
}

/**
 * Saves one per-month choice: on the server first when synced (so a failed
 * save leaves everything as it was and the caller shows the error), queued in
 * the outbox when working offline, then in this browser's store. A failed
 * cache write after a server save still returns the saved choice.
 * @param {string} email The signed-in user's email, hashed into the storage
 *   keys.
 * @param {object} choice kind, month, key (review answers: "student:itemId")
 *   and value (null clears it).
 * @param {Function | null} remote Saves the row on the server, or null when
 *   working offline.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} That kind's map after the change.
 */
export async function saveChoice(email, { kind, month, key, value, ...metadata }, remote, storage) {
  // An exclusion is stored as true; bringing the student back clears it.
  const row = { ...metadata, month, kind, key, value: kind === 'excluded' ? (value ? true : null) : value ?? null }
  const save = {
    amount: () => saveAmountOverride(email, month, key, row.value, storage),
    lesson: () => saveLessonOverride(email, month, key, row.value, storage),
    tier: () => saveTierOverride(email, month, key, row.value, storage),
    review: () => saveReviewResolution(email, invoiceKey(month, key), row.value, storage),
    excluded: () => saveExcludedStudent(email, month, key, !!row.value, storage),
  }[kind]
  if (!save) throw new Error(`Unknown invoice choice: ${kind}.`)
  if (remote) await remote(row)
  else await queuePendingChoice(email, row, storage)
  try {
    return await save()
  } catch {
    // The choice was acknowledged or durably queued. Cache failures must not report that
    // save as refused or leave the caller showing the previous value.
    let all = {}
    try { all = readRecord(CHOICE_STORES[kind] + await sha256Hex(email), storage) } catch { /* blocked cache */ }
    const mapKey = invoiceKey(month, key)
    if (row.value === null) delete all[mapKey]
    else all[mapKey] = row.value
    return all
  }
}

// --- Outbox: changes made while the server can't be reached ------------------
// vocalCalc:settingsPending:<hash> = { version, settings: {doc, baseVersion},
// choices: {"kind|month|key": row} }. `version` is the last server version this
// browser saw; an offline settings save keeps the version it was based on, so
// the next sync can tell whether the account changed meanwhile. Choices are
// last write wins, so they are simply sent again.

const PENDING_KEY_PREFIX = 'vocalCalc:settingsPending:'

/**
 * The outbox key of one choice.
 * @param {object} row A {month, kind, key} row.
 * @returns {string} "kind|month|key".
 */
export function pendingChoiceKey({ kind, month, key }) {
  return `${kind}|${month}|${key}`
}

/**
 * Remembers the server version this browser last saw.
 * @param {string} email The signed-in user's email, hashed into the key.
 * @param {number} version The server version.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<void>}
 */
export async function rememberSettingsVersion(email, version, storage = globalThis.localStorage, doc) {
  await withRecord(PENDING_KEY_PREFIX + await sha256Hex(email), storage, all => advanceBase(all, version, doc))
}

/**
 * Moves the record's remembered server copy forward, never back.
 * @param {object} all The pending record.
 * @param {number} version The server version.
 * @param {object} [doc] Its settings document.
 * @returns {void}
 */
function advanceBase(all, version, doc) {
  if ((all.version ?? -1) > version) return
  all.version = version
  if (doc !== undefined) all.baseDoc = doc
}

/**
 * Queues settings saved offline. Later offline saves replace the document but
 * keep the version the first one was based on.
 * @param {string} email The signed-in user's email, hashed into the key.
 * @param {object} doc The full settings.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<void>}
 */
export async function queuePendingSettings(email, doc, storage = globalThis.localStorage, base) {
  await withRecord(PENDING_KEY_PREFIX + await sha256Hex(email), storage, all => {
    all.settings = { doc, baseVersion: base?.version ?? all.settings?.baseVersion ?? all.version ?? 0 }
    const baseDoc = base?.doc ?? all.baseDoc
    if (baseDoc !== undefined) all.settings.baseDoc = baseDoc
  })
}

/**
 * Replaces the queued settings only if they are still `expected`, so a newer
 * copy queued by another tab is never overwritten.
 * @param {string} email The signed-in user's email, hashed into the key.
 * @param {object} expected loadPending().settings as read.
 * @param {object} next {doc, baseVersion, baseDoc} to queue instead; its base
 *   is also remembered as the latest server copy (rememberSettingsVersion).
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<boolean>} Whether it was replaced.
 */
export async function replacePendingSettings(email, expected, next, storage = globalThis.localStorage) {
  let replaced = false
  await withRecord(PENDING_KEY_PREFIX + await sha256Hex(email), storage, all => {
    if (!sameRecord(all.settings, expected)) return
    all.settings = next
    advanceBase(all, next.baseVersion, next.baseDoc)
    replaced = true
  })
  return replaced
}

/**
 * Queues one choice saved offline.
 * @param {string} email The signed-in user's email, hashed into the key.
 * @param {object} row A {month, kind, key, value} row; null value clears.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<void>}
 */
export async function queuePendingChoice(email, row, storage = globalThis.localStorage) {
  await withRecord(PENDING_KEY_PREFIX + await sha256Hex(email), storage, all => {
    all.choices = { ...all.choices, [row.operationId ?? pendingChoiceKey(row)]: row }
  })
}

/**
 * What is waiting to be sent.
 * @param {string} email The signed-in user's email, hashed into the key.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<{settings: ({doc: object, baseVersion: (number|null)}|null), choices: object[]}>}
 *   The queued settings and choice rows.
 */
export async function loadPending(email, storage = globalThis.localStorage) {
  const all = readRecord(PENDING_KEY_PREFIX + await sha256Hex(email), storage)
  return { settings: all.settings ?? null, choices: Object.values(all.choices ?? {}) }
}

export async function loadSettingsBase(email, storage = globalThis.localStorage) {
  const all = readRecord(PENDING_KEY_PREFIX + await sha256Hex(email), storage)
  return { version: all.version ?? 0, doc: all.baseDoc, choiceRevisions: all.choiceRevisions ?? {} }
}

export async function rememberChoiceRevisions(email, choices, storage = globalThis.localStorage) {
  await withRecord(PENDING_KEY_PREFIX + await sha256Hex(email), storage, all => {
    const revisions = { ...all.choiceRevisions }
    for (const row of choices) {
      const key = pendingChoiceKey(row)
      if ((revisions[key] ?? 0) < row.revision) revisions[key] = row.revision
    }
    all.choiceRevisions = revisions
  })
}

/**
 * Removes what was sent, leaving anything queued since (a changed entry stays).
 * @param {string} email The signed-in user's email, hashed into the key.
 * @param {{settings: (object|null), choices: object[]}} sent loadPending()
 *   output that was sent.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<void>}
 */
export async function clearPending(email, sent, storage = globalThis.localStorage) {
  await withRecord(PENDING_KEY_PREFIX + await sha256Hex(email), storage, all => {
    if (sent.settings && sameRecord(all.settings, sent.settings)) delete all.settings
    for (const row of sent.choices) {
      const k = row.operationId ?? pendingChoiceKey(row)
      if (all.choices && sameRecord(all.choices[k], row)) delete all.choices[k]
    }
  })
}
