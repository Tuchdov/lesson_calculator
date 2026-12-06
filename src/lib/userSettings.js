import { currentMonthKey, datedStudentMerges } from './calendarPayments.js'

export const SETTINGS_KEY_PREFIX = 'vocalCalc:settings:'
// paid_cancellation_phrases/cancelled_keywords/lesson_keywords/makeup_phrases
// use `null` (not `[]`) to mean "never customized, fall back to the built-in
// default list" — an explicit
// `[]` means the user intentionally cleared the list, which must be
// distinguishable from "not customized yet" everywhere these are read.
// student_merges maps a calendar name to the months it bills as another
// student ([{ into, from, until }]), see calendarPayments.js mergedStudentName.
export const DEFAULT_SETTINGS = { custom_prices: {}, customer_details: {}, default_prices: {}, default_message: '', default_invoice_description: '', preview_image: '', paid_cancellation_phrases: null, cancelled_keywords: null, lesson_keywords: null, makeup_phrases: null, student_merges: {}, price_review: null }

/**
 * SHA-256 of a string as hex, used to key storage by account without storing
 * the email.
 * @param {string} str Text to hash.
 * @returns {Promise<string>} The hex digest.
 */
export async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str))
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Load an account's settings, filled in with the defaults; corrupt data loads
 * as the defaults. Merges saved before they had months are dated from `month`
 * and saved back, so the start month stays fixed on later loads.
 * @param {string} email The signed-in user's email, hashed into the storage
 *   key.
 * @param {Storage} [storage] Defaults to localStorage.
 * @param {string} [month] Month key, "YYYY-MM", undated merges start from.
 * @returns {Promise<object>} The settings.
 */
export async function loadUserSettings(email, storage = globalThis.localStorage, month = currentMonthKey()) {
  const key = SETTINGS_KEY_PREFIX + await sha256Hex(email)
  const raw = storage.getItem(key)
  if (!raw) return { ...DEFAULT_SETTINGS }
  let settings
  try {
    settings = { ...DEFAULT_SETTINGS, ...JSON.parse(raw) }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
  const student_merges = datedStudentMerges(settings.student_merges, month)
  if (student_merges === settings.student_merges) return settings
  const dated = { ...settings, student_merges }
  storage.setItem(key, JSON.stringify(dated))
  return dated
}

/**
 * Save an account's settings.
 * @param {string} email The signed-in user's email, hashed into the storage
 *   key.
 * @param {object} settings The full settings.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<void>}
 */
export async function saveUserSettings(email, settings, storage = globalThis.localStorage) {
  const key = SETTINGS_KEY_PREFIX + await sha256Hex(email)
  storage.setItem(key, JSON.stringify(settings))
}
