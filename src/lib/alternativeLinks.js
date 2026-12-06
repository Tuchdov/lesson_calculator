import { sha256Hex } from './userSettings.js'

// vocalCalc:alternativeLinks:<hash>, the Grow links the teacher entered by
// hand (EditableTable's "קישור חלופי"), wrapped for WhatsApp, so one entered
// today can still be sent in a day or two. Kept apart from
// vocalCalc:paymentLinks:, which useBilling imports into the ledger as
// historical links. These never reach Billing.
export const ALTERNATIVE_KEY_PREFIX = 'vocalCalc:alternativeLinks:'

// Older entries are dropped on save, so the store doesn't grow forever.
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000

// Dispatched on window once a save is written, with `{ owner }` in detail,
// so a calculator mounted after the save started reloads the store.
export const ALTERNATIVE_LINKS_SAVED = 'vocalCalc:alternativeLinksSaved'

/**
 * Load the account's entered links.
 * @param {string} email The signed-in user's email, hashed into the storage key.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<object>} Entries keyed by `{month}:{student}`: link,
 *   inputs, version, agorot and savedAt. Empty when there are none or they
 *   are unreadable, including when the browser blocks storage.
 */
export async function loadAlternativeLinks(email, storage) {
  try {
    return parseLinks((storage ?? globalThis.localStorage).getItem(ALTERNATIVE_KEY_PREFIX + await sha256Hex(email)))
  } catch {
    return {}
  }
}

// The stored entries, or {} when there are none or the value is corrupt.
function parseLinks(raw) {
  try {
    const saved = raw ? JSON.parse(raw) : {}
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
  } catch {
    return {}
  }
}

/**
 * Save one entered link, replacing the student's earlier one for that month.
 * The read and write hold a Web Lock on the account's key where the browser
 * has one, so two tabs saving at once don't drop each other's entry.
 * @param {string} email The signed-in user's email, hashed into the storage key.
 * @param {string} key `{month}:{student}` (invoiceKey).
 * @param {object} entry link, inputs, version, agorot and savedAt.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<void>}
 */
export async function saveAlternativeLink(email, key, entry, storage = globalThis.localStorage) {
  const storageKey = ALTERNATIVE_KEY_PREFIX + await sha256Hex(email)
  const write = () => {
    // Read without loadAlternativeLinks' fallback: a store that can't be read
    // fails the save rather than being overwritten with this one entry. A
    // corrupt value has nothing to keep, so it is replaced.
    const links = parseLinks(storage.getItem(storageKey))
    const fresh = Object.fromEntries(Object.entries(links).filter(([, saved]) => entry.savedAt - saved?.savedAt < MAX_AGE_MS))
    storage.setItem(storageKey, JSON.stringify({ ...fresh, [key]: entry }))
  }
  const locks = globalThis.navigator?.locks
  await (locks ? locks.request(storageKey, write) : write())
  globalThis.dispatchEvent?.(new CustomEvent(ALTERNATIVE_LINKS_SAVED, { detail: { owner: email } }))
}

/**
 * The entered link to send, or null once it no longer fits the row: the
 * payer, phone or invoice text changed (inputs), the saved invoice was
 * changed (version), or the amount owed changed or is nothing, so a link
 * isn't sent for another amount or again once paid. Entries saved without
 * an amount are never offered.
 * @param {object} [entry] The saved entry.
 * @param {string} [inputs] linkInputs() for the row now.
 * @param {object} [student] The row's billing student, if any.
 * @param {number} [agorot] What the row owes now: the saved balance, else
 *   this month's charge.
 * @returns {object | null} The entry, or null.
 */
export function usableAlternativeLink(entry, inputs, student, agorot) {
  if (!entry?.link || entry.inputs !== inputs) return null
  if (entry.version !== (student?.currentVersion ?? null)) return null
  if (!(agorot > 0) || entry.agorot !== agorot) return null
  return entry
}
