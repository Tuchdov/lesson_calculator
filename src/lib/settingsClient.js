import { billingRequest } from './billingClient.js'
import { DEFAULT_SETTINGS } from './userSettings.js'

const PATH = '/api/settings'

/**
 * Only the settings the server stores (userSettings.js DEFAULT_SETTINGS), so
 * a leftover key from an older version of the app can't block a save.
 * @param {object} settings The settings as the app holds them.
 * @returns {object} The document to send.
 */
export function settingsDoc(settings) {
  return Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map(key => [key, settings?.[key] ?? DEFAULT_SETTINGS[key]]))
}

/**
 * The teacher's saved settings and per-month choices.
 * @param {Function} getAccessToken Supplies a valid Google access token.
 * @param {string} owner The signed-in account.
 * @param {AbortSignal} [signal] Cancels the request.
 * @returns {Promise<object>} settings ({doc, version} or null) and choices.
 */
export function loadRemote(getAccessToken, owner, signal) {
  return billingRequest(getAccessToken, PATH, undefined, { owner, signal })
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
  return billingRequest(getAccessToken, PATH, { action: 'saveSettings', doc: settingsDoc(settings), baseVersion }, { owner, signal })
}

/**
 * Saves one per-month choice, or clears it with a null value.
 * @param {Function} getAccessToken Supplies a valid Google access token.
 * @param {string} owner The signed-in account.
 * @param {object} choice month, kind, key and value.
 * @returns {Promise<object>} Acknowledgement.
 */
export function setRemoteChoice(getAccessToken, owner, choice) {
  return billingRequest(getAccessToken, PATH, { action: 'setChoice', ...choice }, { owner })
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
  return billingRequest(getAccessToken, PATH, { action: 'importLocal', settings: settingsDoc(settings), choices }, { owner, signal })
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
  return billingRequest(getAccessToken, PATH, { action: 'mergeChoices', choices, overwrite }, { owner, signal })
}
