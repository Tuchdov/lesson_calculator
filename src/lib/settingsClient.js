import { billingRequest } from './billingClient.js'
import { DEFAULT_SETTINGS } from './userSettings.js'

const PATH = '/api/settings'

function requireSaved(saved) {
  if (!saved?.doc || typeof saved.doc !== 'object' || Array.isArray(saved.doc)
    || !Number.isSafeInteger(saved.version) || saved.version < 1) {
    throw Object.assign(new Error('The settings response could not be verified.'), { retryable: true })
  }
  return saved
}

function requireSnapshot(snapshot) {
  if (!snapshot || !Object.hasOwn(snapshot, 'settings') || !Array.isArray(snapshot.choices) || !Array.isArray(snapshot.conflicts)) {
    throw Object.assign(new Error('The settings snapshot could not be verified.'), { retryable: true })
  }
  if (snapshot.settings !== null) requireSaved(snapshot.settings)
  return snapshot
}

/**
 * Only the settings the server stores (userSettings.js DEFAULT_SETTINGS), so
 * a leftover key from an older version of the app can't block a save.
 * @param {object} settings The settings as the app holds them.
 * @returns {object} The document to send.
 */
export function settingsDoc(settings) {
  return Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map(key => [key, settings?.[key] === undefined ? DEFAULT_SETTINGS[key] : settings[key]]))
}

/**
 * The teacher's saved settings and per-month choices.
 * @param {Function} getAccessToken Supplies a valid Google access token.
 * @param {string} owner The signed-in account.
 * @param {AbortSignal} [signal] Cancels the request.
 * @returns {Promise<object>} settings ({doc, version} or null) and choices.
 */
export function loadRemote(getAccessToken, owner, signal) {
  return billingRequest(getAccessToken, PATH, undefined, { owner, signal }).then(requireSnapshot)
}

/**
 * Saves the settings when `baseVersion` is still the latest. A refused save
 * throws with `status` 409 and the newer copy on `body.current`.
 * @param {Function} getAccessToken Supplies a valid Google access token.
 * @param {string} owner The signed-in account.
 * @param {object} settings The full settings.
 * @param {number} baseVersion The version this copy was loaded at.
 * @param {AbortSignal} [signal] Cancels the request.
 * @returns {Promise<{doc: object, version: number}>} The saved copy.
 */
export function saveRemoteSettings(getAccessToken, owner, settings, baseVersion, signal) {
  return billingRequest(getAccessToken, PATH, { action: 'saveSettings', doc: settingsDoc(settings), baseVersion }, { owner, signal }).then(requireSaved)
}

/**
 * Clears the account's price review after the teacher checked it. A review
 * that changed since throws with `status` 409 and the newer copy on
 * `body.current`.
 * @param {Function} getAccessToken Supplies a valid Google access token.
 * @param {string} owner The signed-in account.
 * @param {object} review The price_review the teacher saw.
 * @returns {Promise<{doc: object, version: number}>} The saved copy.
 */
export function acknowledgeRemotePriceReview(getAccessToken, owner, review) {
  const controller = new AbortController()
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error('Price acknowledgement timed out. Refresh or retry to confirm its outcome.'))
    }, 10_000)
  })
  // Race also bounds token acquisition when it does not observe abort.
  return Promise.race([
    billingRequest(getAccessToken, PATH, { action: 'acknowledgePriceReview', review }, { owner, signal: controller.signal }).then(requireSaved),
    timeout,
  ]).finally(() => clearTimeout(timer))
}

/**
 * Saves one per-month choice, or clears it with a null value.
 * @param {Function} getAccessToken Supplies a valid Google access token.
 * @param {string} owner The signed-in account.
 * @param {object} choice month, kind, key and value.
 * @returns {Promise<object>} Acknowledgement.
 */
export function setRemoteChoice(getAccessToken, owner, choice) {
  return billingRequest(getAccessToken, PATH, { action: 'setChoice', ...choice }, { owner }).then(requireSnapshot)
}

/**
 * Uploads this browser's settings and choices to an account that has none.
 * @param {Function} getAccessToken Supplies a valid Google access token.
 * @param {string} owner The signed-in account.
 * @param {object} settings The full settings.
 * @param {object[]} choices payments.js mapsToChoices() output.
 * @param {AbortSignal} [signal] Cancels the request.
 * @returns {Promise<object>} imported, skipped, settings and choices as saved.
 */
export function importLocal(getAccessToken, owner, settings, choices, signal) {
  return billingRequest(getAccessToken, PATH, { action: 'importLocal', settings: settingsDoc(settings), choices }, { owner, signal }).then(requireSnapshot)
}

/**
 * Sends many choices at once: a second browser's fill the gaps, and edits
 * made offline (`overwrite`) replace the saved ones.
 * @param {Function} getAccessToken Supplies a valid Google access token.
 * @param {string} owner The signed-in account.
 * @param {object[]} choices {month, kind, key, value} rows.
 * @param {boolean} overwrite Whether they replace saved choices.
 * @param {AbortSignal} [signal] Cancels the request.
 * @returns {Promise<object>} skipped, settings and every saved choice.
 */
export function mergeRemoteChoices(getAccessToken, owner, choices, overwrite, signal) {
  return billingRequest(getAccessToken, PATH, { action: 'mergeChoices', choices, overwrite }, { owner, signal }).then(requireSnapshot)
}
