import { sha256Hex } from './userSettings.js'

// vocalCalc:alternativeLinks:<hash>, the Grow links the teacher entered by
// hand (EditableTable's "קישור חלופי"), wrapped for WhatsApp, so one entered
// today can still be sent in a day or two. Kept apart from
// vocalCalc:paymentLinks:, which useBilling imports into the ledger as
// historical links. These never reach Billing.
const ALTERNATIVE_KEY_PREFIX = 'vocalCalc:alternativeLinks:'

// Older entries are dropped on save, so the store doesn't grow forever.
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000

/**
 * Load the account's entered links.
 * @param {string} email The signed-in user's email, hashed into the storage key.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} Entries keyed by `{month}:{student}`: link,
 *   inputs, version and savedAt. Empty when there are none or they are
 *   unreadable.
 */
export async function loadAlternativeLinks(email, storage = globalThis.localStorage) {
  try {
    const raw = storage.getItem(ALTERNATIVE_KEY_PREFIX + await sha256Hex(email))
    const saved = raw ? JSON.parse(raw) : {}
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
  } catch {
    return {}
  }
}

/**
 * Save one entered link, replacing the student's earlier one for that month.
 * @param {string} email The signed-in user's email, hashed into the storage key.
 * @param {string} key `{month}:{student}` (invoiceKey).
 * @param {object} entry link, inputs, version and savedAt.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<void>}
 */
export async function saveAlternativeLink(email, key, entry, storage = globalThis.localStorage) {
  const storageKey = ALTERNATIVE_KEY_PREFIX + await sha256Hex(email)
  const links = await loadAlternativeLinks(email, storage)
  const fresh = Object.fromEntries(Object.entries(links).filter(([, saved]) => entry.savedAt - saved?.savedAt < MAX_AGE_MS))
  storage.setItem(storageKey, JSON.stringify({ ...fresh, [key]: entry }))
}

/**
 * The entered link to send, or null once it no longer fits the row: the
 * payer, phone or invoice text changed (inputs), the saved invoice was
 * changed (version), or nothing is owed any more, so a paid link isn't sent
 * again as a reminder.
 * @param {object} [entry] The saved entry.
 * @param {string} [inputs] linkInputs() for the row now.
 * @param {object} [student] The row's billing student, if any.
 * @returns {object | null} The entry, or null.
 */
export function usableAlternativeLink(entry, inputs, student) {
  if (!entry?.link || entry.inputs !== inputs) return null
  if (entry.version !== (student?.currentVersion ?? null)) return null
  if (student && !(student.remainingAgorot > 0)) return null
  return entry
}
