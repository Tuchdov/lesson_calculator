import { DURATIONS, PRICE_TIERS, reviewLegacyPrices, unitAgorot, addedPriceChanges } from '../lib/invoicePrices.js'
import { transaction, query, one } from './db.js'
import { ServiceError } from './serviceError.js'
import { validateMonth } from '../lib/billing.js'
import { DEFAULT_SETTINGS } from '../lib/userSettings.js'
import { record } from '../lib/settingsEdits.js'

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

function priceTable(value, complete) {
  return record(value) && (!complete || DURATIONS.every(duration => Object.hasOwn(value, duration)))
    && Object.entries(value).every(([duration, price]) => DURATIONS.includes(duration)
      && (isMoney(price) || (!complete && (price == null || price === ''
        || typeof price === 'string' && price.trim() !== '' && isMoney(Number(price))))))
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
  for (const name of ['default_message', 'default_invoice_description', 'preview_image']) {
    if (doc[name] != null && typeof doc[name] !== 'string') fail(`Invalid setting: ${name}.`)
  }
  for (const name of ['paid_cancellation_phrases', 'cancelled_keywords', 'lesson_keywords', 'makeup_phrases']) {
    if (doc[name] != null && (!Array.isArray(doc[name]) || doc[name].some(value => typeof value !== 'string'))) fail(`Invalid setting: ${name}.`)
  }
  const defaults = doc.default_prices
  if (defaults != null && (!record(defaults) || (Object.keys(defaults).length
    && (Object.keys(defaults).some(tier => !PRICE_TIERS.includes(tier)) || PRICE_TIERS.some(tier => !priceTable(defaults[tier], true)))))) fail('Invalid default price.')
  for (const prices of Object.values(doc.custom_prices ?? {})) {
    if (!record(prices)) fail('Invalid custom price.')
    const tiers = Object.entries(prices)
    if (!priceTable(prices, false) && !tiers.every(([tier, table]) => PRICE_TIERS.includes(tier) && priceTable(table, false))) fail('Invalid custom price.')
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
  const review = doc.price_review
  if (review != null && (!record(review) || typeof review.reviewed !== 'boolean'
    || (review.original !== undefined && (!record(review.original) || Object.keys(review.original).some(key => !['default_prices', 'custom_prices'].includes(key))))
    || !Array.isArray(review.changes) || review.changes.some(change => !record(change) || !Array.isArray(change.path)
      || change.path.some(part => typeof part !== 'string') || !Number.isFinite(change.from) || change.from < 0 || !isMoney(change.to) || unitAgorot(change.from) / 100 !== change.to))) fail('Invalid price review.')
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
  // Rounded prices change charges; every browser must show the review, and
  // saveMonth refuses invoices until it is acknowledged.
  const normalized = reviewLegacyPrices(cleaned)
  return { ...normalized, skipped }
}

/**
 * The price review a save leaves stored. The review is server-owned: a save
 * can only add entries for prices it actually rounds (so replaying an old
 * copy can't bring back an acknowledged review, and a null can't clear one),
 * merged with the stored review. Only acknowledgePriceReview clears it.
 * @param {object|null} storedDoc The saved document.
 * @param {object} doc The incoming document.
 * @returns {object|null} The price review to store.
 */
function nextPriceReview(storedDoc, doc) {
  const stored = storedDoc?.price_review ?? null
  const added = addedPriceChanges(doc, storedDoc)
  if (!added.length) return stored
  const paths = new Set(added.map(change => JSON.stringify(change.path)))
  // Each change keeps its pre-rounding price (`from`), so no copy of the
  // price tables is needed (pricesBeforeReview).
  return { changes: [...(stored?.changes ?? []).filter(change => !paths.has(JSON.stringify(change.path))), ...added], reviewed: false }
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

// Marks a refused reuse of an operation ID. ':' never occurs in real IDs.
const REUSED_PREFIX = 'reused:'

function isOperationId(value) {
  return typeof value === 'string' && /^[\w-]{1,100}$/.test(value)
}

/**
 * Checks a choice operation before it touches the database.
 * @param {object} input month, kind, key, value, baseRevision and
 *   operationId.
 * @returns {void} Throws a 400 when invalid.
 */
function requireOperation({ month, kind, key, value, baseRevision, operationId }) {
  requireChoiceKey({ month, kind, key })
  if (value !== null) requireChoice(kind, value)
  if (!isOperationId(operationId)) fail('Reload to edit monthly choices with a current operation ID.')
  if (baseRevision !== null && (!Number.isSafeInteger(baseRevision) || baseRevision < 0)) fail('Invalid invoice choice revision.')
}

/**
 * The details an operation ID is bound to; a replay must match them.
 * @param {object} choice The queued operation.
 * @returns {string} Its serialized input.
 */
function operationInput({ month, kind, key, value, baseRevision, conflictId, keepSaved, previousOperationId }) {
  return JSON.stringify([month, kind, key, value, baseRevision, conflictId, keepSaved, previousOperationId])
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

function choiceAddress(owner, { month, kind, key }) {
  return [owner, month, kind, key]
}

function importChoiceStatements(owner, choice) {
  const address = choiceAddress(owner, choice)
  const value = JSON.stringify(choice.value)
  return [
    {
      sql: `INSERT INTO invoice_choice_conflicts(owner_id,month,kind,choice_key,proposed_value,source_id)
        SELECT ?,?,?,?,?,? FROM invoice_choices WHERE owner_id=? AND month=? AND kind=? AND choice_key=? AND value!=?
        ON CONFLICT(owner_id,source_id) DO NOTHING`,
      args: [...address, value, 'import:' + JSON.stringify([choice.month, choice.kind, choice.key, choice.value]), ...address, value],
    },
    {
      sql: 'INSERT INTO invoice_choices(owner_id,month,kind,choice_key,value) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING',
      args: [...address, value],
    },
  ]
}

/**
 * The teacher's settings and per-month invoice choices, so they follow her to
 * any browser. Settings save with a version number: a save from an outdated
 * copy is refused with the current one, instead of overwriting newer changes.
 * Choice revisions include clears so replay cannot resurrect a deleted value.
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
    const choices = await query(tx, 'SELECT month,kind,choice_key,value,revision FROM invoice_choices WHERE owner_id=? ORDER BY month,kind,choice_key', [owner])
    const conflicts = await query(tx, 'SELECT id,month,kind,choice_key,proposed_value FROM invoice_choice_conflicts WHERE owner_id=? AND resolved_at IS NULL ORDER BY id', [owner])
    // Every change to the conflict list adds an operation or a conflict row,
    // and triggers count both (009_choice_stamps), so this orders snapshots.
    const stamp = await one(tx, 'SELECT stamp FROM invoice_choice_stamps WHERE owner_id=?', [owner])
    return {
      conflictStamp: stamp?.stamp ?? 0,
      conflicts: conflicts.map(c => ({ id: c.id, month: c.month, kind: c.kind, key: c.choice_key, value: JSON.parse(c.proposed_value) })),
      settings: row ? { doc: JSON.parse(row.doc), version: row.version } : null,
      choices: choices.map(c => ({ month: c.month, kind: c.kind, key: c.choice_key, value: JSON.parse(c.value), revision: c.revision })),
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
      const review = nextPriceReview(row ? JSON.parse(row.doc) : null, doc)
      if (review !== null || Object.hasOwn(doc, 'price_review')) doc = { ...doc, price_review: review }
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
   * @returns {Promise<{saved: boolean}>} Acknowledgement. `stale` marks a
   *   value that already matched but was not based on the saved revision, so
   *   a queued successor cannot use that revision.
   */
  async function writeChoice(tx, owner, operation) {
    // Every refusal below is thrown before the first write, so a caller may
    // record it with refuseChoice() and continue the transaction.
    const { month, kind, key, value, baseRevision, operationId, conflictId, keepSaved, previousOperationId } = operation
    const input = operationInput(operation)
    const prior = await priorOperation(tx, owner, operationId)
    if (prior) {
      if (prior.input !== input) fail('This choice operation ID belongs to different details.', 409, { reused: true })
      return JSON.parse(prior.outcome)
    }
    const address = choiceAddress(owner, { month, kind, key })
    const current = await one(tx, 'SELECT value,revision FROM invoice_choices WHERE owner_id=? AND month=? AND kind=? AND choice_key=?', address)
    const revision = current?.revision ?? 0
    const currentValue = current ? JSON.parse(current.value) : null
    let expected = baseRevision
    if (previousOperationId) {
      const predecessor = await priorOperation(tx, owner, previousOperationId)
      if (!predecessor || JSON.stringify(JSON.parse(predecessor.input).slice(0, 3)) !== JSON.stringify([month, kind, key])) fail('Earlier choice edit is still pending.', 409, { deferred: true })
      const outcome = JSON.parse(predecessor.outcome)
      // A refused reuse of the predecessor's ID makes it ambiguous which edit
      // the successor follows, so it is reviewed instead of trusted.
      const trusted = outcome.saved && !outcome.stale && !await priorOperation(tx, owner, REUSED_PREFIX + previousOperationId)
      expected = trusted ? outcome.choice.revision : -1
    }
    if (conflictId !== undefined) {
      const conflict = await one(tx, 'SELECT proposed_value FROM invoice_choice_conflicts WHERE owner_id=? AND month=? AND kind=? AND choice_key=? AND id=? AND resolved_at IS NULL', [...address, conflictId])
      if (!conflict) fail('This choice has already been reviewed. Reload the saved choices.', 409)
      if (revision !== expected) fail('The saved choice changed. Reload and compare the values again.', 409)
      if (!keepSaved && conflict.proposed_value !== JSON.stringify(value)) fail('Review the original choice before applying it.', 409)
      await tx.execute({ sql: 'UPDATE invoice_choice_conflicts SET resolved_at=CURRENT_TIMESTAMP WHERE owner_id=? AND id=?', args: [owner, conflictId] })
    }
    let choice = { month, kind, key, value: currentValue, revision }
    let saved = true
    let stale = false
    if (!keepSaved && (value !== null || currentValue !== null) && JSON.stringify(value) !== JSON.stringify(currentValue)) {
      if ((expected ?? 0) !== revision) {
        saved = false
        await tx.execute({ sql: 'INSERT INTO invoice_choice_conflicts(owner_id,month,kind,choice_key,proposed_value,source_id) VALUES(?,?,?,?,?,?)', args: [...address, JSON.stringify(value), 'edit:' + operationId] })
      } else {
        choice = { ...choice, value, revision: revision + 1 }
        await tx.execute({
          sql: `INSERT INTO invoice_choices(owner_id,month,kind,choice_key,value,revision) VALUES(?,?,?,?,?,?)
            ON CONFLICT(owner_id,month,kind,choice_key) DO UPDATE SET value=excluded.value,revision=excluded.revision,updated_at=CURRENT_TIMESTAMP`,
          args: [...address, JSON.stringify(value), choice.revision],
        })
      }
    } else if (!keepSaved && value === null && !current && (expected ?? 0) === 0) {
      // A clear of a missing value must also establish a revision.
      choice = { ...choice, revision: 1 }
      await tx.execute({ sql: "INSERT INTO invoice_choices(owner_id,month,kind,choice_key,value,revision) VALUES(?,?,?,?,'null',1)", args: address })
    } else if (!keepSaved && expected != null && expected !== revision) {
      // Already matching, but from an outdated or failed predecessor. A null
      // base (no revision known offline) claims nothing, so it isn't stale.
      stale = true
    }
    return recordOutcome(tx, owner, operationId, input, { operationId, saved, choice, ...(stale ? { stale } : {}) })
  }

  /**
   * Records a queued choice the server will never accept, so its replay and
   * any queued successor get a definite answer instead of a retry.
   * @param {object} tx The transaction.
   * @param {string} owner The teacher.
   * @param {object} choice The refused operation.
   * @param {string} reason Why it was refused.
   * @returns {Promise<object>} {operationId, saved: false, refused}.
   */
  async function refuseChoice(tx, owner, choice, reason) {
    const { operationId } = choice
    const outcome = { operationId, saved: false, refused: reason, choice: null }
    if (!isOperationId(operationId)) return outcome
    const input = operationInput(choice)
    const prior = await priorOperation(tx, owner, operationId)
    if (prior) {
      if (prior.input === input) return JSON.parse(prior.outcome)
      await markReused(tx, owner, operationId, input, outcome)
      return outcome
    }
    return recordOutcome(tx, owner, operationId, input, outcome)
  }

  /**
   * Records that an operation ID was reused for different details. Kept
   * across requests: a successor may arrive in a later batch.
   * @param {object} tx The transaction.
   * @param {string} owner The teacher.
   * @param {string} operationId The reused ID.
   * @param {string} input The refused operation's details.
   * @param {object} outcome Its refusal.
   * @returns {Promise<void>}
   */
  async function markReused(tx, owner, operationId, input, outcome) {
    await tx.execute({ sql: 'INSERT OR IGNORE INTO invoice_choice_operations(owner_id,operation_id,input,outcome) VALUES(?,?,?,?)', args: [owner, REUSED_PREFIX + operationId, input, JSON.stringify(outcome)] })
  }

  async function priorOperation(tx, owner, operationId) {
    return one(tx, 'SELECT input,outcome FROM invoice_choice_operations WHERE owner_id=? AND operation_id=?', [owner, operationId])
  }

  async function recordOutcome(tx, owner, operationId, input, outcome) {
    await tx.execute({ sql: 'INSERT INTO invoice_choice_operations(owner_id,operation_id,input,outcome) VALUES(?,?,?,?)', args: [owner, operationId, input, JSON.stringify(outcome)] })
    return outcome
  }

  async function setChoice(owner, choice) {
    requireOperation(choice)
    let refusal
    const result = await transaction(db, async tx => {
      try {
        return { ...await writeChoice(tx, owner, choice), ...await read(tx, owner) }
      } catch (err) {
        if (!err.reused) throw err
        // Refused before any write: commit the reuse marker, then refuse.
        refusal = err
        await refuseChoice(tx, owner, choice, err.message)
      }
    })
    if (refusal) throw refusal
    return result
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
      for (const c of valid) statements.push(...importChoiceStatements(owner, c))
      await tx.batch(statements)
      return { imported: true, skipped: skipped + cleaned.skipped, priceChanges: cleaned.changes, ...await read(tx, owner) }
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
    if (overwrite) {
      if (!Array.isArray(choices) || choices.length > 40) fail('Provide at most 40 queued choice operations.')
      return transaction(db, async tx => {
        const acknowledgements = []
        for (const choice of choices) {
          try {
            requireOperation(choice ?? {})
            acknowledgements.push(await writeChoice(tx, owner, choice))
          } catch (err) {
            // A refused row would otherwise roll back and block every later
            // sync. Invalid rows (400) and definite refusals (409: a reused
            // operation ID, a reviewed conflict) never succeed on a retry. One
            // whose earlier edit hasn't arrived yet is left unrecorded, so the
            // browser sends it again after that edit.
            if (!(err instanceof ServiceError) || ![400, 409].includes(err.status)) throw err
            if (err.deferred) acknowledgements.push({ operationId: choice.operationId, saved: false, deferred: true, choice: null })
            else acknowledgements.push(await refuseChoice(tx, owner, choice ?? {}, err.message))
          }
        }
        return { acknowledgements, skipped: 0, ...await read(tx, owner) }
      })
    }
    const { valid, skipped } = validChoices(choices)
    return transaction(db, async tx => {
      if (valid.length) await tx.batch(valid.flatMap(choice => importChoiceStatements(owner, choice)))
      return { skipped, ...await read(tx, owner) }
    })
  }

  /**
   * Clears the price review that blocks invoices, once the teacher has
   * reviewed exactly the changes stored.
   * @param {string} owner The teacher.
   * @param {object} input review (the price_review the teacher saw).
   * @returns {Promise<{doc: object, version: number, cleared?: boolean}>} The
   *   saved copy, with `cleared` when this call cleared the review (its only
   *   change from the previous version); a changed review throws 409 with
   *   the current copy.
   */
  async function acknowledgePriceReview(owner, { review }) {
    return transaction(db, async tx => {
      const row = await one(tx, 'SELECT doc,version FROM user_settings WHERE owner_id=?', [owner])
      if (!row) fail('Settings not found.', 404)
      const doc = JSON.parse(row.doc)
      if (doc.price_review == null) return { doc, version: row.version }
      if (JSON.stringify(doc.price_review) !== JSON.stringify(review)) {
        fail('The price changes to review have changed. Review them again.', 409, { current: { doc, version: row.version } })
      }
      const next = { doc: { ...doc, price_review: null }, version: row.version + 1 }
      await tx.execute({ sql: 'UPDATE user_settings SET doc=?,version=?,updated_at=CURRENT_TIMESTAMP WHERE owner_id=?', args: [JSON.stringify(next.doc), next.version, owner] })
      return { ...next, cleared: true }
    })
  }

  return { getAll, saveSettings, setChoice, importLocal, mergeChoices, acknowledgePriceReview }
}
