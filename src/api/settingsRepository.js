import { transaction, query, one } from './db.js'
import { ServiceError } from './serviceError.js'
import { validateMonth } from '../lib/billing.js'
import { DEFAULT_SETTINGS } from '../lib/userSettings.js'

const MAX_DOC_BYTES = 256 * 1024
const MAX_NAME = 160
const MAX_CHOICES = 5000
const KINDS = ['amount', 'lesson', 'tier', 'review', 'excluded']
const REVIEW_MODES = ['prorata', 'base', 'fixed', 'free']

/**
 * Throws the ServiceError the API adapters turn into an HTTP response.
 * @param {string} message What went wrong, shown to the teacher.
 * @param {number} [status] HTTP status; 400 by default.
 * @param {object} [extra] Fields added to the error (e.g. the current copy).
 * @returns {never} Always throws.
 */
function fail(message, status = 400, extra) {
  throw Object.assign(new ServiceError(status, message), extra)
}

/**
 * A shekel amount as the calculator stores it: 0 or more, at most two
 * decimals.
 * @param {*} value The amount.
 * @returns {boolean} Whether it is valid.
 */
function isMoney(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1_000_000 && Math.abs(value * 100 - Math.round(value * 100)) < 1e-6
}

/**
 * Checks a settings document has only the known settings, with the shapes the
 * app reads (userSettings.js DEFAULT_SETTINGS).
 * @param {*} doc The document.
 * @returns {object} It, unchanged; throws a 400 otherwise.
 */
function requireSettings(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail('Invalid settings.')
  if (new TextEncoder().encode(JSON.stringify(doc)).byteLength > MAX_DOC_BYTES) fail('Settings are too large to save.')
  for (const key of Object.keys(doc)) {
    if (!Object.hasOwn(DEFAULT_SETTINGS, key)) fail(`Unknown setting: ${key}.`)
  }
  for (const key of ['custom_prices', 'customer_details', 'student_merges']) {
    const value = doc[key]
    if (value == null) continue
    if (typeof value !== 'object' || Array.isArray(value)) fail(`Invalid setting: ${key}.`)
    for (const name of Object.keys(value)) {
      if (!name.trim()) fail('A student name is missing.')
      if (name.length > MAX_NAME) fail('A student name is too long.')
    }
  }
  for (const prices of Object.values(doc.custom_prices ?? {})) {
    if (!prices || typeof prices !== 'object') fail('Invalid custom price.')
    for (const tier of Object.values(prices)) {
      // A price is either one per-length table ({60,45,30}) or one per tier.
      const table = typeof tier === 'object' && tier !== null ? Object.values(tier) : [tier]
      if (table.some(price => price !== '' && price != null && !isMoney(Number(price)))) fail('Invalid custom price.')
    }
  }
  for (const details of Object.values(doc.customer_details ?? {})) {
    if (!details || typeof details !== 'object' || Array.isArray(details)) fail('Invalid customer details.')
    for (const field of ['phone', 'full_name', 'payment_profile', 'invoice_description', 'message']) {
      if (details[field] != null && typeof details[field] !== 'string') fail('Invalid customer details.')
    }
  }
  for (const entry of Object.values(doc.student_merges ?? {})) {
    // Legacy strings and single ranges are still read by calendarPayments.
    if (typeof entry === 'string') {
      if (!entry.trim() || entry.length > MAX_NAME) fail('Invalid student merge.')
      continue
    }
    const ranges = Array.isArray(entry) ? entry : [entry]
    for (const range of ranges) {
      if (!range || typeof range !== 'object' || Array.isArray(range) || typeof range.into !== 'string' || !range.into.trim() || range.into.length > MAX_NAME) fail('Invalid student merge.')
      if (range.from != null && !validateMonth(range.from)) fail('Invalid student merge month.')
      if (range.until != null && !validateMonth(range.until)) fail('Invalid student merge month.')
      if (range.from && range.until && range.from >= range.until) fail('Invalid student merge range.')
    }
  }
  return doc
}

/**
 * A browser's settings with the per-student entries the server can't store
 * (blank or overlong names) left out, so one leftover entry from an older
 * version of the app can't block the whole upload.
 * @param {*} doc The document.
 * @returns {{doc: *, skipped: number}} The cleaned document and how many
 *   entries were left out.
 */
function cleanSettings(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { doc, skipped: 0 }
  let skipped = 0
  const cleaned = { ...doc }
  for (const key of ['custom_prices', 'customer_details', 'student_merges']) {
    const value = doc[key]
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    cleaned[key] = Object.fromEntries(Object.entries(value).filter(([name]) => {
      const ok = !!name.trim() && name.length <= MAX_NAME
      if (!ok) skipped++
      return ok
    }))
  }
  return { doc: cleaned, skipped }
}

/**
 * Checks one per-month choice against the shape its kind is read with
 * (payments.js stores, rowPricing.js).
 * @param {string} kind amount, lesson, tier, review or excluded.
 * @param {*} value The choice.
 * @returns {*} It, unchanged; throws a 400 otherwise.
 */
function requireChoice(kind, value) {
  const ok = {
    amount: () => isMoney(value),
    lesson: () => value && typeof value === 'object' && ['60', '45', '30'].every(d => Number.isInteger(value[d]) && value[d] >= 0 && value[d] <= 1000),
    tier: () => value === 'regular',
    review: () => value && REVIEW_MODES.includes(value.mode)
      && (value.amount === undefined && value.mode !== 'fixed'
        || (typeof value.amount === 'number' || typeof value.amount === 'string' && value.amount.trim() !== '') && isMoney(Number(value.amount))),
    excluded: () => value === true,
  }[kind]
  if (!ok?.()) fail('Invalid invoice choice.')
  return value
}

/**
 * Checks where a choice is filed: a month, a known kind and a student name
 * (a review answer adds ":itemId").
 * @param {object} input month, kind and key.
 * @returns {void} Throws a 400 when invalid.
 */
function requireChoiceKey({ month, kind, key }) {
  if (!validateMonth(month)) fail('Invalid month.')
  if (!KINDS.includes(kind)) fail('Invalid invoice choice.')
  if (typeof key !== 'string' || !key.trim() || key.length > MAX_NAME * 2) fail('Invalid student name.')
}

/**
 * Whether a choice row can be stored, without throwing.
 * @param {*} choice A {month, kind, key, value} row.
 * @returns {boolean} Whether it is valid.
 */
function isValidChoice(choice) {
  try {
    requireChoiceKey(choice ?? {})
    requireChoice(choice.kind, choice.value)
    return true
  } catch {
    return false
  }
}

/**
 * The storable rows of an uploaded list; throws a 400 when it isn't a list
 * or is too long.
 * @param {*} choices [{month, kind, key, value}].
 * @returns {{valid: object[], skipped: number}} The rows to store and how many
 *   were left out.
 */
function validChoices(choices) {
  if (!Array.isArray(choices) || choices.length > MAX_CHOICES) fail('Too many invoice choices to import.')
  const valid = choices.filter(isValidChoice)
  return { valid, skipped: choices.length - valid.length }
}

/**
 * The statement that stores one choice row.
 * @param {string} owner The teacher.
 * @param {object} choice A valid {month, kind, key, value} row.
 * @param {boolean} overwrite Whether it replaces a saved choice for the same
 *   invoice, or only fills a gap.
 * @returns {object} The libSQL statement.
 */
function insertChoice(owner, { month, kind, key, value }, overwrite) {
  return {
    sql: `INSERT INTO invoice_choices(owner_id,month,kind,choice_key,value) VALUES(?,?,?,?,?)
      ON CONFLICT(owner_id,month,kind,choice_key) DO ${overwrite ? 'UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP' : 'NOTHING'}`,
    args: [owner, month, kind, key, JSON.stringify(value)],
  }
}

/**
 * The teacher's settings and per-month invoice choices, so they follow her to
 * any browser. Settings save with a version number: a save from an outdated
 * copy is refused with the current one, instead of overwriting newer changes.
 * Choices are one row each and last write wins.
 * @param {object} db A libSQL client (db.js).
 * @returns {object} getAll, saveSettings, setChoice, importLocal and
 *   mergeChoices.
 */
export function createSettingsRepository(db) {
  /**
   * The owner's settings and every saved choice.
   * @param {object} tx The client or transaction.
   * @param {string} owner The teacher.
   * @returns {Promise<object>} settings ({doc, version} or null) and choices.
   */
  async function read(tx, owner) {
    const row = await one(tx, 'SELECT doc,version FROM user_settings WHERE owner_id=?', [owner])
    const choices = await query(tx, 'SELECT month,kind,choice_key,value FROM invoice_choices WHERE owner_id=? ORDER BY month,kind,choice_key', [owner])
    return {
      settings: row ? { doc: JSON.parse(row.doc), version: row.version } : null,
      choices: choices.map(c => ({ month: c.month, kind: c.kind, key: c.choice_key, value: JSON.parse(c.value) })),
    }
  }

  /**
   * Everything saved for the teacher.
   * @param {string} owner The teacher.
   * @returns {Promise<object>} settings ({doc, version} or null) and choices.
   */
  async function getAll(owner) {
    return transaction(db, tx => read(tx, owner), 'read')
  }

  /**
   * Replaces the settings document when the caller saw the latest version.
   * @param {string} owner The teacher.
   * @param {object} input doc and baseVersion (0 before the first save).
   * @returns {Promise<{doc: object, version: number}>} The saved copy; a
   *   409 carrying `current` when another save came first.
   */
  async function saveSettings(owner, { doc, baseVersion }) {
    requireSettings(doc)
    if (!Number.isSafeInteger(baseVersion) || baseVersion < 0) fail('Invalid settings version.')
    return transaction(db, async tx => {
      const row = await one(tx, 'SELECT doc,version FROM user_settings WHERE owner_id=?', [owner])
      if ((row?.version ?? 0) !== baseVersion) {
        fail('Settings were changed on another device.', 409, { current: row ? { doc: JSON.parse(row.doc), version: row.version } : null })
      }
      const version = baseVersion + 1
      await tx.execute(row
        ? { sql: 'UPDATE user_settings SET doc=?,version=?,updated_at=CURRENT_TIMESTAMP WHERE owner_id=?', args: [JSON.stringify(doc), version, owner] }
        : { sql: 'INSERT INTO user_settings(owner_id,doc,version) VALUES(?,?,?)', args: [owner, JSON.stringify(doc), version] })
      return { doc, version }
    })
  }

  /**
   * Saves one per-month choice, or removes it when `value` is null.
   * @param {string} owner The teacher.
   * @param {object} input month, kind, key and value.
   * @returns {Promise<{saved: boolean}>} Acknowledgement.
   */
  async function setChoice(owner, { month, kind, key, value }) {
    requireChoiceKey({ month, kind, key })
    if (value === null) {
      await db.execute({ sql: 'DELETE FROM invoice_choices WHERE owner_id=? AND month=? AND kind=? AND choice_key=?', args: [owner, month, kind, key] })
      return { saved: true }
    }
    requireChoice(kind, value)
    await db.execute({
      sql: `INSERT INTO invoice_choices(owner_id,month,kind,choice_key,value) VALUES(?,?,?,?,?)
        ON CONFLICT(owner_id,month,kind,choice_key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`,
      args: [owner, month, kind, key, JSON.stringify(value)],
    })
    return { saved: true }
  }

  /**
   * First upload from a browser that kept everything locally. Only fills an
   * account that has no saved settings yet, so it never overwrites anything.
   * @param {string} owner The teacher.
   * @param {object} input settings (a settings document) and choices
   *   ([{month, kind, key, value}]).
   * Entries the server can't store (old values the app no longer allows) are
   * left out and counted, instead of refusing everything else.
   * @returns {Promise<object>} imported (whether it was used), skipped (entries
   *   left out), plus getAll().
   */
  async function importLocal(owner, { settings, choices = [] }) {
    const cleaned = cleanSettings(settings)
    requireSettings(cleaned.doc)
    const { valid, skipped } = validChoices(choices)
    return transaction(db, async tx => {
      if (await one(tx, 'SELECT 1 AS found FROM user_settings WHERE owner_id=?', [owner])) return { imported: false, skipped: 0, ...await read(tx, owner) }
      const statements = [{ sql: 'INSERT INTO user_settings(owner_id,doc,version) VALUES(?,?,1)', args: [owner, JSON.stringify(cleaned.doc)] }]
      for (const c of valid) statements.push(insertChoice(owner, c, false))
      await tx.batch(statements)
      return { imported: true, skipped: skipped + cleaned.skipped, ...await read(tx, owner) }
    })
  }

  /**
   * Adds many choices at once: a second browser's choices fill the gaps
   * (`overwrite` false), and edits made offline replace what was saved
   * (`overwrite` true). A null value clears the choice when overwriting.
   * Invalid rows are left out and counted.
   * @param {string} owner The teacher.
   * @param {object} input choices ([{month, kind, key, value}]) and overwrite.
   * @returns {Promise<object>} skipped (rows left out), plus getAll().
   */
  async function mergeChoices(owner, { choices = [], overwrite = false }) {
    const clears = overwrite && Array.isArray(choices) ? choices.filter(c => c?.value === null) : []
    const { valid, skipped } = validChoices(Array.isArray(choices) ? choices.filter(c => c?.value !== null) : choices)
    const removable = clears.filter(c => { try { requireChoiceKey(c); return true } catch { return false } })
    return transaction(db, async tx => {
      const statements = [
        ...removable.map(c => ({ sql: 'DELETE FROM invoice_choices WHERE owner_id=? AND month=? AND kind=? AND choice_key=?', args: [owner, c.month, c.kind, c.key] })),
        ...valid.map(c => insertChoice(owner, c, overwrite)),
      ]
      if (statements.length) await tx.batch(statements)
      return { skipped: skipped + clears.length - removable.length, ...await read(tx, owner) }
    })
  }

  return { getAll, saveSettings, setChoice, importLocal, mergeChoices }
}
