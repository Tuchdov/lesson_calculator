import { requestsForProcess } from './paymentResultMatching.js'
import { transaction, query, one } from './db.js'
import { ServiceError } from './serviceError.js'
import { normalizeAlias, validateMonth } from '../lib/billing.js'
import { scheduleResolvedPayloads } from './payloadRetention.js'

/**
 * A new random row identifier (a UUID without dashes).
 * @returns {string} The identifier.
 */
export const id = () => crypto.randomUUID().replaceAll('-', '')
/**
 * Throws the ServiceError the API adapters turn into an HTTP response.
 * @param {string} message What went wrong, shown to the teacher.
 * @param {number} [status] HTTP status; 409 by default.
 * @returns {never} Always throws.
 */
export const fail = (message, status = 409) => { throw new ServiceError(status, message) }
/**
 * Accepts only an opaque identifier (8–100 URL-safe characters).
 * @param {*} value The identifier from the request.
 * @returns {string} It, unchanged; throws a 400 otherwise.
 */
export function requireId(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(value)) fail('Invalid request identifier.', 400)
  return value
}
/**
 * Accepts only whole agorot within the ledger's limit.
 * @param {*} value The amount in agorot.
 * @param {boolean} [allowZero] Whether 0 is valid.
 * @returns {number} It, unchanged; throws a 400 otherwise.
 */
export function requireMoney(value, allowZero = false) {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1) || value > 100_000_000) fail('Invalid amount.', 400)
  return value
}
/**
 * Accepts only a student revision the browser could have read.
 * @param {*} value The revision from the request.
 * @returns {void} Throws a 400 when invalid.
 */
function requireRevision(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail('Invalid billing revision. Refresh before continuing.', 400)
}
/**
 * How the teacher checked a manual record (5–1000 characters).
 * @param {*} value The evidence text.
 * @returns {string} It, trimmed; throws a 400 otherwise.
 */
export function requireEvidence(value) {
  if (typeof value !== 'string' || value.trim().length < 5 || value.length > 1000) fail('Record how this was checked in Grow or your payment records.', 400)
  return value.trim()
}
/**
 * What an issued invoice was calculated from, checked against its charge, so
 * the saved record explains the amount.
 * @param {object} entry A saveMonth entry: student, chargeAgorot and an
 *   optional calculation (lessons, prices, extraAgorot, overrideAgorot).
 * @returns {object} The snapshot stored with the invoice.
 */
function calculationSnapshot(entry) {
  if (!entry.calculation) return { student: normalizeAlias(entry.student), chargeAgorot: entry.chargeAgorot }
  // extraAgorot: what review items and whole-shekel rounding add on top of
  // the lessons (rowPricing.js computeRowAmount).
  const { lessons, prices, overrideAgorot, extraAgorot = 0 } = entry.calculation
  requireMoney(extraAgorot, true)
  const snapshot = { student: normalizeAlias(entry.student), chargeAgorot: entry.chargeAgorot, lessons: {}, prices: {}, extraAgorot, overrideAgorot: overrideAgorot ?? null }
  for (const duration of ['60', '45', '30']) {
    if (!Number.isSafeInteger(lessons?.[duration]) || lessons[duration] < 0 || lessons[duration] > 1000) fail('Invalid lesson count.', 400)
    requireMoney(prices?.[duration], true)
    snapshot.lessons[duration] = lessons[duration]
    snapshot.prices[duration] = prices[duration]
  }
  if (overrideAgorot != null) requireMoney(overrideAgorot, true)
  const calculated = ['60', '45', '30'].reduce((n, duration) => n + lessons[duration] * prices[duration], extraAgorot)
  if ((overrideAgorot ?? calculated) !== entry.chargeAgorot) fail('Invoice calculation does not match the saved charge.', 400)
  return snapshot
}
/**
 * A normalized student name as aliases store it.
 * @param {string} name The name.
 * @returns {string} It, unchanged; throws a 400 otherwise.
 */
function requireAliasName(name) {
  if (!name || name.length > 160) fail('Invalid student name.', 400)
  return name
}

/**
 * Accepts only a "YYYY-MM" billing month.
 * @param {*} month The month from the request.
 * @returns {string} It, unchanged; throws a 400 otherwise.
 */
function monthKey(month) {
  if (!validateMonth(month)) fail('Invalid billing month.', 400)
  return month
}
/**
 * SHA-256 of a value's JSON, for idempotency keys and payload hashes.
 * @param {*} value Any JSON-serializable value.
 * @returns {Promise<string>} The hex digest.
 */
export async function digest(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * The billing ledger for one Grow environment and merchant: invoices,
 * balances, payment-link requests and manually recorded payments. Every write
 * runs in a transaction and checks the student's revision, so a stale tab can't
 * overwrite a newer record.
 * @param {object} db A libSQL client (db.js).
 * @param {object} options environment, merchant, mode ("shadow", "live" or
 *   "recovery") and now.
 * @returns {object} The repository's operations.
 */
function reusableLink(request, student, month) {
  return request?.state === 'ready' && request.holds_slot === 1 && request.revision === student.revision && request.month === month && !student.hold
}

export function createBillingRepository(db, { environment, merchant, mode = 'shadow', now = Date.now }) {
  if (!['sandbox', 'production'].includes(environment) || !merchant) fail('Configure the billing environment and merchant.', 503)
  const scope = ['grow', environment, merchant]
  const financialIdentity = transactionId => JSON.stringify([...scope, transactionId])
  /**
   * Loads one of the owner's students, optionally requiring a revision.
   * @param {object} tx The transaction.
   * @param {string} owner The teacher.
   * @param {string} studentId The student.
   * @param {number} [revision] The revision the caller last read.
   * @returns {Promise<object>} The student row; throws when missing or changed.
   */
  async function student(tx, owner, studentId, revision) {
    const row = await one(tx, 'SELECT * FROM students WHERE owner_id=? AND id=?', [owner, studentId])
    if (!row) fail('Student not found.', 404)
    if (revision !== undefined && revision !== row.revision) fail('Billing changed. Refresh before continuing.')
    return row
  }
  /**
   * Marks a student's billing as changed, invalidating older tabs and links.
   * @param {object} tx The transaction.
   * @param {string} studentId The student.
   * @returns {Promise<void>}
   */
  async function updateRevision(tx, studentId) {
    await tx.execute({ sql: 'UPDATE students SET revision=revision+1 WHERE id=?', args: [studentId] })
  }
  /**
   * Refuses charges while the account's rounded prices await acknowledgement
   * (settingsRepository price_review), whichever client sends them.
   * @param {object} tx The transaction.
   * @param {string} owner The teacher.
   * @returns {Promise<void>}
   */
  async function requireReviewedPrices(tx, owner) {
    const review = await one(tx, "SELECT json_extract(doc,'$.price_review.reviewed') AS reviewed FROM user_settings WHERE owner_id=? AND json_type(doc,'$.price_review')='object'", [owner])
    if (review && !review.reviewed) fail('Review the imported price changes before issuing these invoices.')
  }
  /**
   * Recomputes why collection is paused for a student (an unconfirmed report,
   * unapplied credit, a conflicting link result or an unreviewed historical
   * link), or clears it.
   * @param {object} tx The transaction.
   * @param {string} studentId The student.
   * @returns {Promise<void>}
   */
  async function refreshHold(tx, studentId) {
    const pending = await one(tx, `SELECT e.id FROM payment_events e JOIN payment_requests r ON r.id=e.request_id
      WHERE r.student_id=? AND e.state NOT IN ('confirmed','dismissed') LIMIT 1`, [studentId])
    const credit = await one(tx, 'SELECT id FROM payment_balances WHERE student_id=? AND net_agorot>allocated_agorot LIMIT 1', [studentId])
    const conflict = await one(tx, "SELECT id FROM payment_requests WHERE student_id=? AND state='needs_review' LIMIT 1", [studentId])
    const legacy = await one(tx, 'SELECT id FROM legacy_links WHERE student_id=? AND reviewed=0 LIMIT 1', [studentId])
    await tx.execute({ sql: 'UPDATE students SET hold=? WHERE id=?', args: [pending ? 'Payment reported — check Grow before collecting again.' : credit ? 'Unapplied payment credit — review before collecting again.' : conflict ? 'Conflicting link results — review in Grow.' : legacy ? 'Historical payment link — check its payment/closure status in Grow.' : null, studentId] })
  }
  /**
   * Every calendar name the owner's students are known by.
   * @param {object} tx The transaction.
   * @param {string} owner The teacher.
   * @returns {Promise<Map<string, object>>} Student rows by alias.
   */
  async function aliasMap(tx, owner) {
    const rows = await query(tx, 'SELECT s.*,a.alias FROM students s JOIN student_aliases a ON a.student_id=s.id WHERE a.owner_id=?', [owner])
    return new Map(rows.map(row => [row.alias, row]))
  }
  /**
   * The student a calendar name belongs to, queuing a new one (and its alias)
   * when the name is unknown.
   * @param {string} owner The teacher.
   * @param {string} name The normalized calendar name.
   * @param {Map<string, object>} aliases aliasMap(), updated in place.
   * @param {object[]} statements The batch the inserts are added to.
   * @returns {object} The student row.
   */
  function importedStudent(owner, name, aliases, statements) {
    requireAliasName(name)
    if (aliases.has(name)) return aliases.get(name)
    const row = { id: id(), display_name: name, revision: 0 }
    statements.push({ sql: 'INSERT INTO students(id,owner_id,display_name) VALUES(?,?,?)', args: [row.id, owner, name] })
    statements.push({ sql: 'INSERT INTO student_aliases(owner_id,alias,student_id) VALUES(?,?,?)', args: [owner, name, row.id] })
    aliases.set(name, row)
    return row
  }
  /**
   * A student's unpaid invoices up to a month, oldest first.
   * @param {object} tx The transaction.
   * @param {string} owner The teacher.
   * @param {string} studentId The student.
   * @param {string} month The last month included.
   * @returns {Promise<object[]>} Invoice balances with `outstanding`.
   */
  async function outstanding(tx, owner, studentId, month) {
    return query(tx, `SELECT *, total_agorot-paid_agorot AS outstanding FROM invoice_balances
      WHERE owner_id=? AND student_id=? AND month<=? AND total_agorot>paid_agorot ORDER BY month,id`, [owner, studentId, month])
  }
  /**
   * Applies a payment to invoices in order, never beyond what each still owes;
   * any remainder stays as unapplied credit.
   * @param {object} tx The transaction.
   * @param {object} payment The payment row.
   * @param {object[]} invoices Targets in order, each with an optional `cap`.
   * @returns {Promise<void>}
   */
  async function allocate(tx, payment, invoices) {
    let remaining = payment.amount_agorot
    const balances = await query(tx, 'SELECT id,total_agorot-paid_agorot AS outstanding FROM invoice_balances WHERE owner_id=? AND student_id=?', [payment.owner_id, payment.student_id])
    const statements = []
    for (const invoice of invoices) {
      const current = balances.find(b => b.id === invoice.id)
      if (!current) fail('Invoice allocation target not found.')
      const amount = Math.min(remaining, current.outstanding, invoice.cap ?? Infinity)
      if (amount > 0) {
        statements.push({ sql: 'INSERT INTO payment_allocations(id,owner_id,student_id,payment_id,invoice_id,agorot) VALUES(?,?,?,?,?,?)', args: [id(), payment.owner_id, payment.student_id, payment.id, invoice.id, amount] })
        remaining -= amount
      }
    }
    if (statements.length) await tx.batch(statements)
  }
  /**
   * Undoes part of a payment's allocations, newest invoice first, with
   * offsetting rows (history is never rewritten).
   * @param {object} tx The transaction.
   * @param {string} owner The teacher.
   * @param {string} studentId The student.
   * @param {string} paymentId The payment.
   * @param {number} amount Agorot to unwind.
   * @returns {Promise<void>}
   */
  async function reverseAllocations(tx, owner, studentId, paymentId, amount) {
    const allocations = await query(tx, `SELECT a.*, a.agorot + COALESCE((SELECT SUM(r.agorot) FROM payment_allocations r WHERE r.reverses_id=a.id),0) AS available
      FROM payment_allocations a JOIN invoices i ON i.id=a.invoice_id WHERE a.payment_id=? AND a.agorot>0 ORDER BY i.month DESC,a.rowid DESC`, [paymentId])
    const statements = []
    for (const allocation of allocations) {
      const take = Math.min(amount, allocation.available)
      if (take > 0) {
        statements.push({ sql: 'INSERT INTO payment_allocations(id,owner_id,student_id,payment_id,invoice_id,agorot,reverses_id) VALUES(?,?,?,?,?,?,?)', args: [id(), owner, studentId, paymentId, allocation.invoice_id, -take, allocation.id] })
        amount -= take
      }
    }
    if (amount !== 0) fail('Allocation reversal could not be reconciled.')
    if (statements.length) await tx.batch(statements)
  }

  /**
   * Everything the calculator shows for a month: each student's saved charge,
   * earlier balance, payments, pending reports, holds and payment-link request.
   * @param {string} owner The teacher.
   * @param {string} month Month key.
   * @returns {Promise<object>} The billing view.
   */
  async function getBilling(owner, month) {
    monthKey(month)
    return transaction(db, async tx => {
      const students = await query(tx, 'SELECT * FROM students WHERE owner_id=? ORDER BY display_name', [owner])
      const invoices = await query(tx, 'SELECT * FROM invoice_balances WHERE owner_id=? AND month<=? ORDER BY month,id', [owner, month])
      const aliases = await query(tx, 'SELECT * FROM student_aliases WHERE owner_id=?', [owner])
      const legacy = await query(tx, 'SELECT id,student_id,month,amount_agorot,url FROM legacy_links WHERE owner_id=? AND reviewed=0', [owner])
      const results = await query(tx, `SELECT p.id,p.request_id,p.process_id,p.amount_agorot FROM payment_request_results p
        JOIN payment_requests r ON r.id=p.request_id WHERE r.owner_id=? AND p.reviewed_at IS NULL ORDER BY p.id`, [owner])
      const requests = await query(tx, "SELECT * FROM payment_requests WHERE owner_id=? AND (holds_slot=1 OR state='needs_review')", [owner])
      const pending = await query(tx, `SELECT e.id,e.transaction_id,e.amount_agorot,e.status_code,e.state,e.supported,r.student_id
        FROM payment_events e JOIN payment_requests r ON r.id=e.request_id WHERE r.owner_id=? AND e.state NOT IN ('confirmed','dismissed')`, [owner])
      const payments = await query(tx, 'SELECT * FROM payment_balances WHERE owner_id=? ORDER BY created_at DESC,id', [owner])
      const notices = await query(tx, `SELECT j.id,j.operation,j.state,j.error,e.transaction_id FROM integration_jobs j
        JOIN payment_events e ON e.id=j.event_id JOIN payment_requests r ON r.id=e.request_id
        WHERE r.owner_id=? AND j.state='needs_review' ORDER BY j.rowid DESC LIMIT 50`, [owner])
      const unmatched = await query(tx, `SELECT id,process_id,transaction_id,amount_agorot FROM payment_events
        WHERE provider='grow' AND environment=? AND merchant=? AND request_id IS NULL
        AND forwarding_authenticated=1 AND state='quarantined' ORDER BY received_at,id`, [environment, merchant])
      const control = await one(tx, 'SELECT * FROM billing_control WHERE id=1')
      return {
        mode, recovery: control?.mode !== 'normal' || mode === 'recovery', month, currency: 'ILS',
        capabilities: { automaticVerification: false, recoverByRequestId: false, deactivateLink: false },
        integrationNotices: notices.map(j => ({ id: j.id, operation: j.operation, transactionId: j.transaction_id, error: j.error })),
        unmatchedReports: unmatched.length,
        unmatchedReceipts: unmatched.map(e => ({ id: e.id, processId: e.process_id, transactionId: e.transaction_id, amountAgorot: e.amount_agorot })),
        students: students.map(s => {
          const bills = invoices.filter(i => i.student_id === s.id)
          const current = bills.find(i => i.month === month)
          const priorAgorot = bills.filter(i => i.month < month).reduce((n, i) => n + i.total_agorot - i.paid_agorot, 0)
          const request = requests.find(r => r.student_id === s.id && r.holds_slot === 1)
          const unresolved = r => results.filter(p => p.request_id === r.id).map(p => ({ id: p.id, processId: p.process_id, amountAgorot: p.amount_agorot }))
          const processIds = r => [...new Set(unresolved(r).map(p => p.processId))]
          const reusable = reusableLink(request, s, month)
          return {
            id: s.id, name: s.display_name, revision: s.revision, hold: s.hold,
            aliases: aliases.filter(a => a.student_id === s.id).map(a => a.alias),
            legacy: legacy.filter(l => l.student_id === s.id).map(l => ({ id: l.id, month: l.month, amountAgorot: l.amount_agorot, url: l.url })),
            invoices: bills.map(i => ({ id: i.id, month: i.month, chargeAgorot: i.total_agorot, paidAgorot: i.paid_agorot, version: i.version })),
            currentAgorot: current?.total_agorot ?? 0, currentVersion: current?.version ?? null,
            paidAgorot: bills.reduce((n, i) => n + i.paid_agorot, 0), priorAgorot,
            remainingAgorot: priorAgorot + (current ? current.total_agorot - current.paid_agorot : 0),
            pending: pending.filter(e => e.student_id === s.id).map(e => ({ id: e.id, transactionId: e.transaction_id, amountAgorot: e.amount_agorot, statusCode: e.status_code, state: e.state, supported: !!e.supported })),
            payments: payments.filter(p => p.student_id === s.id).map(p => ({ id: p.id, source: p.source, amountAgorot: p.amount_agorot, netAgorot: p.net_agorot, creditAgorot: p.net_agorot - p.allocated_agorot })),
            reviewRequests: requests.filter(r => r.student_id === s.id && r.state === 'needs_review' && !r.holds_slot).map(r => ({ id: r.id, processIds: processIds(r), results: unresolved(r), reviewReason: r.review_reason })),
            request: request ? { id: request.id, requestId: request.request_id, state: request.state, reusable, amountAgorot: request.amount_agorot, link: reusable ? request.url : null, title: request.link_title, image: request.link_image, inputs: request.link_inputs, processIds: processIds(request), results: unresolved(request), reviewReason: request.review_reason } : null,
          }
        }),
      }
    }, 'read')
  }

  /**
   * Issues the month's invoices. An invoice already issued must match exactly;
   * changing it needs an explicit adjustment.
   * @param {string} owner The teacher.
   * @param {object} input month and entries (student, chargeAgorot, version,
   *   calculation).
   * @returns {Promise<object>} getBilling() after the save.
   */
  async function saveMonth(owner, { month, entries, batchId }) {
    monthKey(month)
    if (!Array.isArray(entries) || !entries.length || entries.length > 100) fail('Provide 1–100 invoice entries.', 400)
    const names = entries.map(e => normalizeAlias(e?.student))
    if (names.some(name => !name)) fail('Invalid student name.', 400)
    if (new Set(names).size !== names.length) fail('Duplicate student entries.', 400)
    if (batchId !== undefined) requireId(batchId)
    const inputHash = batchId ? await digest([month, entries]) : null
    await transaction(db, async tx => {
      if (batchId) {
        const previous = await one(tx, 'SELECT input_hash FROM invoice_save_batches WHERE owner_id=? AND operation_id=?', [owner, batchId])
        if (previous) {
          if (previous.input_hash !== inputHash) fail('Invoice batch ID belongs to different entries.')
          return
        }
      }
      await requireReviewedPrices(tx, owner)
      const aliases = await aliasMap(tx, owner)
      const choiceConflicts = await query(tx, 'SELECT kind,choice_key FROM invoice_choice_conflicts WHERE owner_id=? AND month=? AND resolved_at IS NULL', [owner, month])
      const resolved = new Set(names.map(name => aliases.get(name)?.id).filter(Boolean))
      const reviewedNames = new Set([...names, ...[...aliases].filter(([, row]) => resolved.has(row.id)).map(([alias]) => alias)])
      if (choiceConflicts.some(({ kind, choice_key: key }) => kind === 'review'
        ? [...reviewedNames].some(name => key.startsWith(name + ':'))
        : reviewedNames.has(normalizeAlias(key)))) fail('Review the conflicting monthly choices before issuing these invoices.')
      const previousInvoices = await query(tx, 'SELECT * FROM invoice_balances WHERE owner_id=? AND month=?', [owner, month])
      const statements = []
      const seen = new Set()
      for (const entry of entries) {
        requireMoney(entry.chargeAgorot, true)
        const name = normalizeAlias(entry.student)
        if (entry.studentId !== undefined && (aliases.get(name)?.id ?? null) !== entry.studentId) {
          fail('The student linked to this calendar name changed. Refresh and review the invoice before saving.')
        }
        const s = importedStudent(owner, name, aliases, statements)
        if (seen.has(s.id)) fail('Multiple calendar names refer to one student. Consolidate their charges before saving.')
        seen.add(s.id)
        const previous = previousInvoices.find(i => i.student_id === s.id)
        if (previous) {
          if (previous.version !== entry.version || previous.total_agorot !== entry.chargeAgorot) fail('An issued invoice changed. Refresh or record an explicit adjustment.')
          continue
        }
        if (entry.version != null) fail('Invoice version does not exist.')
        const snapshot = JSON.stringify(calculationSnapshot(entry))
        statements.push({ sql: 'INSERT INTO invoices(id,owner_id,student_id,month,charge_agorot,snapshot) VALUES(?,?,?,?,?,?)', args: [id(), owner, s.id, month, entry.chargeAgorot, snapshot] })
        statements.push({ sql: 'UPDATE students SET revision=revision+1 WHERE id=?', args: [s.id] })
      }
      if (batchId) statements.push({ sql: 'INSERT INTO invoice_save_batches(owner_id,operation_id,input_hash) VALUES(?,?,?)', args: [owner, batchId, inputHash] })
      // One SQL batch avoids hundreds of remote round trips within a short libSQL transaction.
      if (statements.length) await tx.batch(statements)
    })
    const billing = await getBilling(owner, month)
    return batchId ? { ...billing, savedBatchId: batchId } : billing
  }

  /**
   * Reserves the student's single payment-link slot before Make is called, with
   * the amount fixed from saved invoices. Retrying the same requestId returns the
   * existing request instead of dispatching again.
   * @param {string} owner The teacher.
   * @param {object} input studentId, requestId, revision, month and the link
   *   fields (see billingClient.js paymentInput).
   * @param {object} [link] title, image and inputs (payments.js linkInputs)
   *   kept to present and check the link later.
   * @returns {Promise<object>} The request row, with `dispatch` true when the
   *   caller should call Make.
   */
  async function claimRequest(owner, input, link = {}) {
    requireId(input.requestId)
    monthKey(input.month)
    // Every field that shapes the Grow invoice, so a request ID can't be
    // reused for a link with different wording, profile or preview.
    const details = [input.lessonStudent, input.paymentProfile, input.invoiceDescription, input.numberOfLessons, input.previewImage].map(v => v ?? null)
    const payloadHash = await digest([input.studentId, input.month, input.revision, input.studentName, input.phone, ...(details.some(v => v !== null) ? [details] : [])])
    return transaction(db, async tx => {
      const control = await one(tx, 'SELECT mode FROM billing_control WHERE id=1')
      if (mode !== 'live' || control?.mode !== 'normal') fail('Collection is disabled until billing setup/recovery is complete.', 503)
      const s = await student(tx, owner, input.studentId)
      const previous = await one(tx, 'SELECT * FROM payment_requests WHERE owner_id=? AND request_id=?', [owner, input.requestId])
        ?? await one(tx, 'SELECT * FROM payment_requests WHERE owner_id=? AND student_id=? AND payload_hash=? AND (holds_slot=1 OR pre_dispatch_retry=1) ORDER BY rowid DESC LIMIT 1', [owner, s.id, payloadHash])
      if (previous) {
        if (previous.payload_hash !== payloadHash) fail('This request ID belongs to different payment details.')
        if (previous.state === 'ready' && !reusableLink(previous, s, input.month)) fail('This link is stale. Review its status in Grow before replacing it.')
        if (!previous.pre_dispatch_retry) return { ...previous, dispatch: false }
        if (s.revision !== input.revision || s.hold) fail('Billing changed. Refresh before preparing a link.')
        if (await one(tx, 'SELECT id FROM payment_requests WHERE student_id=? AND holds_slot=1', [s.id])) fail('Resolve the existing payment link before preparing another.')
        await tx.execute({ sql: "UPDATE payment_requests SET pre_dispatch_retry=0,holds_slot=1,state='dispatching' WHERE id=?", args: [previous.id] })
        return { ...previous, dispatch: true }
      }
      if (s.revision !== input.revision) fail('Billing changed. Refresh before preparing a link.')
      if (s.hold) fail(s.hold)
      const active = await one(tx, 'SELECT id FROM payment_requests WHERE owner_id=? AND student_id=? AND holds_slot=1', [owner, s.id])
      if (active) fail('Resolve the existing payment link in Grow before preparing another.')
      const bills = await outstanding(tx, owner, s.id, input.month)
      const amount = bills.reduce((n, b) => n + b.outstanding, 0)
      requireMoney(amount)
      const request = { id: id(), owner_id: owner, student_id: s.id, request_id: input.requestId, revision: s.revision, amount_agorot: amount, month: input.month, state: 'dispatching', snapshot: JSON.stringify(bills.map(i => [i.id, i.version, i.outstanding])), environment, merchant, dispatch: true }
      await tx.execute({ sql: 'INSERT INTO payment_requests(id,owner_id,student_id,request_id,payload_hash,snapshot,revision,amount_agorot,month,state,environment,merchant,link_title,link_image,link_inputs) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', args: [request.id, owner, s.id, input.requestId, payloadHash, request.snapshot, s.revision, amount, input.month, request.state, environment, merchant, link.title ?? null, link.image ?? null, link.inputs ?? null] })
      await tx.batch(bills.map(bill => ({ sql: 'INSERT INTO request_items(request_id,owner_id,student_id,invoice_id,agorot,invoice_version) VALUES(?,?,?,?,?,?)', args: [request.id, owner, s.id, bill.id, bill.outstanding, bill.version] })))
      return request
    })
  }

  /**
   * Records Make's result for a request. A different result for the same
   * request, or one arriving after it was closed, is held for review.
   * @param {string} requestId The ledger request.
   * @param {object} result link, processId, processToken and amountAgorot.
   * @returns {Promise<{state: string}>} The request's state afterwards.
   */
  async function completeRequest(requestId, { link, processId, processToken, amountAgorot }) {
    requireId(requestId)
    requireMoney(amountAgorot)
    if (typeof link !== 'string' || !link.startsWith('https://') || typeof processId !== 'string' || !/^[\w-]{1,100}$/.test(processId) || typeof processToken !== 'string' || !processToken || processToken.length > 300) fail('Invalid payment result.', 400)
    try { new URL(link) } catch { fail('Invalid payment link URL.', 400) }
    return transaction(db, async tx => {
      const r = await one(tx, 'SELECT * FROM payment_requests WHERE id=? AND environment=? AND merchant=?', [requestId, environment, merchant])
      if (!r) fail('Payment request not found.', 404)
      const result = await tx.execute({
        sql: `INSERT INTO payment_request_results(request_id,process_id,process_token,url,amount_agorot)
          VALUES(?,?,?,?,?) ON CONFLICT(request_id,process_id,process_token,url,amount_agorot) DO NOTHING`,
        args: [r.id, processId, processToken, link, amountAgorot],
      })
      const current = await student(tx, r.owner_id, r.student_id)
      if (!result.rowsAffected) {
        const sendable = reusableLink(r, current, r.month)
        return { state: r.state === 'ready' && !sendable ? 'needs_review' : r.state, link: sendable ? r.url : null }
      }

      const matches = await requestsForProcess(tx, environment, merchant, processId)
      let reason = null
      if (matches.length > 1) {
        reason = 'Grow process belongs to multiple requests. Reconcile it in Grow.'
        await tx.execute({
          sql: `UPDATE payment_events SET request_id=NULL,state='quarantined'
            WHERE provider='grow' AND environment=? AND merchant=? AND process_id=? AND state='reported'`,
          args: [environment, merchant, processId],
        })
        await tx.batch(matches.map(match => ({
          sql: "UPDATE payment_requests SET state='needs_review',review_reason=? WHERE id=?", args: [reason, match.id],
        })))
        for (const match of matches) await refreshHold(tx, match.student_id)
      } else {
        const unmatched = await query(tx, `SELECT id FROM payment_events WHERE provider='grow' AND environment=? AND merchant=?
          AND process_id=? AND request_id IS NULL AND forwarding_authenticated=1 AND state='quarantined'`, [environment, merchant, processId])
        if (unmatched.length) {
          await tx.batch(unmatched.flatMap(event => [
            { sql: "UPDATE payment_events SET request_id=?,state='reported' WHERE id=?", args: [r.id, event.id] },
            { sql: "INSERT INTO integration_jobs(id,operation,event_id) VALUES(?,'verify',?) ON CONFLICT(operation,event_id) DO UPDATE SET state='pending',error=NULL,generation=generation+1,lease_until=0", args: [id(), event.id] },
          ]))
          reason = 'Payment reported before the link was ready. Check its status in Grow.'
        }
        if (r.process_id || ['cancelled', 'completed', 'needs_review'].includes(r.state)) reason = 'Unexpected Grow link result. Review each process in Grow.'
        else if (amountAgorot !== r.amount_agorot) reason = 'Grow returned a different amount. Review the link in Grow.'
        else if (!r.holds_slot || current.revision !== r.revision || current.hold) reason = 'Grow created the link after billing changed. Check its closure or payment status in Grow.'
      }
      const state = reason ? 'needs_review' : 'ready'
      // Keep the first usable URL as the primary result. History also holds ambiguous process IDs.
      if (!r.process_id && matches.length === 1) {
        await tx.execute({ sql: 'UPDATE payment_requests SET url=?,process_id=?,process_token=? WHERE id=?', args: [link, processId, processToken, r.id] })
      }
      await tx.execute({ sql: 'UPDATE payment_requests SET state=?,review_reason=?,pre_dispatch_retry=0 WHERE id=?', args: [state, reason, r.id] })
      await refreshHold(tx, r.student_id)
      return { state, link: state === 'ready' ? link : null, reason }
    })
  }
  /**
   * Marks a dispatch whose outcome was lost, so it is never retried blindly.
   * @param {string} requestId The ledger request.
   * @returns {Promise<void>}
   */
  async function deferRequest(requestId) {
    const result = await db.execute({ sql: "UPDATE payment_requests SET state='cancelled',holds_slot=0,pre_dispatch_retry=1 WHERE id=? AND state='dispatching'", args: [requestId] })
    return result.rowsAffected === 1
  }

  async function unknownRequest(requestId) {
    await db.execute({ sql: "UPDATE payment_requests SET state='unknown' WHERE id=? AND state='dispatching'", args: [requestId] })
  }

  /**
   * Records a cash or bank payment the teacher checked, idempotent by actionId.
   * @param {string} owner The teacher.
   * @param {object} input studentId, revision, actionId, month, source,
   *   amountAgorot and evidence.
   * @returns {Promise<object>} getBilling() afterwards.
   */
  async function recordManual(owner, input) {
    requireRevision(input.revision)
    requireId(input.actionId)
    requireMoney(input.amountAgorot)
    const evidence = requireEvidence(input.evidence)
    if (!['cash', 'bank'].includes(input.source)) fail('Choose cash or bank transfer. Confirm Grow reports separately.', 400)
    monthKey(input.month)
    const detailsHash = await digest([input.studentId, input.source, input.month, input.amountAgorot, evidence])
    await transaction(db, async tx => {
      const previous = await one(tx, 'SELECT * FROM payments WHERE owner_id=? AND identity=?', [owner, input.actionId])
      if (previous) {
        if (previous.details_hash !== detailsHash) fail('Payment action ID was reused with different details.')
        return
      }
      await student(tx, owner, input.studentId, input.revision)
      const payment = { id: id(), owner_id: owner, student_id: input.studentId, amount_agorot: input.amountAgorot }
      await tx.execute({ sql: 'INSERT INTO payments(id,owner_id,student_id,source,identity,amount_agorot,evidence,details_hash) VALUES(?,?,?,?,?,?,?,?)', args: [payment.id, owner, input.studentId, input.source, input.actionId, input.amountAgorot, evidence, detailsHash] })
      await allocate(tx, payment, await outstanding(tx, owner, input.studentId, input.month))
      await updateRevision(tx, input.studentId)
      await refreshHold(tx, input.studentId)
    })
    return getBilling(owner, input.month)
  }

  /**
   * Posts a reported Grow payment after the teacher checked it in Grow.
   * @param {string} owner The teacher.
   * @param {object} input eventId, month and evidence.
   * @returns {Promise<object>} getBilling() afterwards.
   */
  async function confirmEvent(owner, input) {
    monthKey(input.month)
    await postEvent(owner, input)
    return getBilling(owner, monthKey(input.month))
  }

  /**
   * Posts a reported Grow payment once, with the evidence it was checked by:
   * the teacher's, or an automatic Grow lookup's.
   * @param {string} owner The teacher.
   * @param {object} input eventId, evidence and requireReady: only post while
   *   the request is still ready for exactly the reported amount, as an
   *   automatic check found it.
   * @returns {Promise<void>}
   */
  async function postEvent(owner, input) {
    const evidence = requireEvidence(input.evidence)
    await transaction(db, async tx => {
      const event = await one(tx, `SELECT e.*,r.owner_id,r.student_id,r.amount_agorot AS requested_amount FROM payment_events e JOIN payment_requests r ON r.id=e.request_id
        WHERE e.id=? AND r.owner_id=?`, [input.eventId, owner])
      if (!event) fail('Payment report not found.', 404)
      if (event.state === 'dismissed') fail('This report has been dismissed. Refresh Billing before continuing.')
      if (event.state === 'confirmed') return
      if (event.status_code !== '2' || !event.supported) fail('This event is not a supported single-payment ILS paid report. Reconcile it in Grow.')
      if (input.requireReady) {
        const request = await one(tx, 'SELECT state,holds_slot FROM payment_requests WHERE id=?', [event.request_id])
        if (request.state !== 'ready' || !request.holds_slot || event.requested_amount !== event.amount_agorot) fail('The payment request changed before automatic confirmation.')
        // However the transaction was reformatted, a dismissal of it stands until the teacher confirms it.
        if (await one(tx, `SELECT id FROM payment_events WHERE provider=? AND environment=? AND merchant=? AND process_id=? AND transaction_id=? AND state='dismissed' LIMIT 1`,
          [event.provider, event.environment, event.merchant, event.process_id, event.transaction_id])) fail('The teacher dismissed this transaction. Confirm it manually if it is a real payment.')
      }
      const identity = financialIdentity(event.transaction_id)
      let payment = await one(tx, "SELECT * FROM payments WHERE owner_id=? AND source='grow' AND identity=?", [owner, identity])
      if (payment && (payment.amount_agorot !== event.amount_agorot || payment.request_id !== event.request_id)) fail('Conflicting reports for the same transaction. Review in Grow.')
      if (!payment) {
        await student(tx, owner, event.student_id)
        payment = { id: id(), owner_id: owner, student_id: event.student_id, amount_agorot: event.amount_agorot }
        await tx.execute({ sql: "INSERT INTO payments(id,owner_id,student_id,source,identity,amount_agorot,evidence,request_id) VALUES(?,?,?,'grow',?,?,?,?)", args: [payment.id, owner, event.student_id, identity, event.amount_agorot, evidence, event.request_id] })
        const items = await query(tx, 'SELECT i.id,r.agorot AS cap FROM request_items r JOIN invoices i ON i.id=r.invoice_id WHERE r.request_id=? ORDER BY i.month,i.id', [event.request_id])
        await allocate(tx, payment, items)
        await updateRevision(tx, event.student_id)
      }
      // Different transport events for one confirmed transaction share one principal.
      await tx.execute({ sql: `UPDATE integration_payloads SET purge_after=NULL WHERE id IN (
        SELECT id FROM payment_events WHERE request_id=? AND transaction_id=? AND amount_agorot=? AND status_code='2' AND supported=1 AND state NOT IN ('confirmed','dismissed'))`, args: [event.request_id, event.transaction_id, event.amount_agorot] })
      await tx.execute({ sql: "UPDATE payment_events SET state='confirmed',payment_id=? WHERE request_id=? AND transaction_id=? AND amount_agorot=? AND status_code='2' AND supported=1 AND state!='dismissed'", args: [payment.id, event.request_id, event.transaction_id, event.amount_agorot] })
      const completed = await tx.execute({ sql: "UPDATE payment_requests SET state='completed',holds_slot=0,resolution=? WHERE id=? AND state NOT IN ('needs_review','cancelled','completed')", args: [evidence, event.request_id] })
      if (completed.rowsAffected) await tx.execute({
        sql: 'UPDATE payment_request_results SET evidence=?,reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP WHERE request_id=? AND reviewed_at IS NULL',
        args: [evidence, owner, event.request_id],
      })
      const reports = await query(tx, 'SELECT id FROM payment_events WHERE payment_id=?', [payment.id])
      if (reports.length) await tx.batch(reports.map(report => ({ sql: "UPDATE integration_jobs SET state='done',error=NULL,lease_until=0,generation=generation+1 WHERE operation='verify' AND event_id=?", args: [report.id] })))
      const approval = await one(tx, "SELECT j.id FROM integration_jobs j JOIN payment_events e ON e.id=j.event_id WHERE j.operation='approve' AND e.payment_id=? LIMIT 1", [payment.id])
      if (!approval) await tx.execute({ sql: "INSERT INTO integration_jobs(id,operation,event_id) VALUES(?,'approve',?)", args: [id(), event.id] })
      await scheduleResolvedPayloads(tx, now())
      await refreshHold(tx, event.student_id)
    })
  }

  /**
   * Frees a student's link slot once the teacher confirmed the link is closed
   * in Grow and Make has stopped retrying.
   * @param {string} owner The teacher.
   * @param {object} input requestId, revision, month, evidence, providerClosed
   *   and dispatchSettled.
   * @returns {Promise<object>} getBilling() afterwards.
   */
  async function closeRequest(owner, input) {
    requireRevision(input.revision)
    monthKey(input.month)
    const evidence = requireEvidence(input.evidence)
    if (input.providerClosed !== true || input.dispatchSettled !== true) fail('Confirm the Make execution has finished and the Grow link is closed with no payment in progress.', 400)
    await transaction(db, async tx => {
      const r = await one(tx, 'SELECT * FROM payment_requests WHERE owner_id=? AND id=?', [owner, input.requestId])
      if (!r) fail('Payment request not found.', 404)
      if (input.resultId !== undefined) {
        const result = await one(tx, 'SELECT * FROM payment_request_results WHERE request_id=? AND id=?', [r.id, input.resultId])
        if (!result) fail('Grow result not found.', 404)
        if (result.reviewed_at) {
          if (result.evidence !== evidence) fail('This result was already reviewed with different evidence.')
          return
        }
      } else {
        const closure = await one(tx, 'SELECT evidence FROM payment_request_closures WHERE request_id=? AND revision=?', [r.id, input.revision])
        if (closure) {
          if (closure.evidence !== evidence) fail('This closure was already recorded with different evidence.')
          return
        }
      }
      if (input.resultId === undefined && ['completed', 'cancelled'].includes(r.state)) {
        if (r.state === 'cancelled' && r.resolution !== evidence) fail('This request was already closed with different evidence.')
        return
      } else if (input.resultId === undefined && r.resolution != null && await one(tx, 'SELECT id FROM payment_request_results WHERE request_id=? AND reviewed_at IS NULL LIMIT 1', [r.id])) {
        // Reopened after a close with a new process: that process is closed
        // by its result ID. Without one, this is only a replay of the earlier
        // close (an old tab's retry), which must not review the new process.
        if (r.resolution === evidence) return
        fail('Review each Grow process before releasing this request.')
      }
      await student(tx, owner, r.student_id, input.revision)
      const results = await query(tx, 'SELECT id FROM payment_request_results WHERE request_id=? AND reviewed_at IS NULL', [r.id])
      if (input.resultId === undefined && results.length > 1) fail('Review each Grow process before releasing this request.')
      const reviewId = input.resultId ?? results[0]?.id
      if (reviewId !== undefined) {
        await tx.execute({ sql: 'UPDATE payment_request_results SET evidence=?,reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=?', args: [evidence, owner, reviewId] })
      } else {
        await tx.execute({ sql: 'INSERT INTO payment_request_closures(request_id,revision,evidence,reviewed_by) VALUES(?,?,?,?)', args: [r.id, input.revision, evidence, owner] })
      }
      if (results.length <= 1) {
        // A paid request reopened for a stray process stays completed. A
        // reopened request keeps its original resolution, so replaying its
        // first close still matches.
        const paid = await one(tx, 'SELECT id FROM payment_balances WHERE request_id=? AND net_agorot>0 LIMIT 1', [r.id])
        await tx.execute({ sql: 'UPDATE payment_requests SET state=?,holds_slot=0,resolution=COALESCE(resolution,?),review_reason=NULL WHERE id=?', args: [paid ? 'completed' : 'cancelled', evidence, r.id] })
      }
      await updateRevision(tx, r.student_id)
      await refreshHold(tx, r.student_id)
    })
    return getBilling(owner, monthKey(input.month))
  }

  /**
   * Dismisses a payment report without changing balances, after it was
   * reconciled in Grow.
   * @param {string} owner The teacher.
   * @param {object} input eventId, month and evidence.
   * @returns {Promise<object>} getBilling() afterwards.
   */
  async function resolveEvent(owner, input) {
    monthKey(input.month)
    const evidence = requireEvidence(input.evidence)
    await transaction(db, async tx => {
      const event = await one(tx, `SELECT e.*,r.student_id FROM payment_events e LEFT JOIN payment_requests r ON r.id=e.request_id
        WHERE e.id=? AND (r.owner_id=? OR (e.request_id IS NULL AND e.provider='grow' AND e.environment=?
          AND e.merchant=? AND e.forwarding_authenticated=1 AND e.state IN ('quarantined','dismissed')))`, [input.eventId, owner, environment, merchant])
      if (!event) fail('Payment report not found.', 404)
      if (event.state === 'confirmed') fail('This is a posted payment. Record a verified reversal instead.')
      if (event.state === 'dismissed') {
        const resolution = await one(tx, 'SELECT evidence FROM payment_event_resolutions WHERE event_id=?', [event.id])
        if (resolution?.evidence !== evidence) fail('This report was already resolved with different evidence.')
        return
      }
      await tx.execute({ sql: 'INSERT INTO payment_event_resolutions(event_id,owner_id,evidence) VALUES(?,?,?)', args: [event.id, owner, evidence] })
      await tx.execute({ sql: "UPDATE payment_events SET state='dismissed' WHERE id=?", args: [event.id] })
      await tx.execute({ sql: "UPDATE integration_jobs SET state='done',error=?,generation=generation+1,lease_until=0 WHERE event_id=? AND operation='verify'", args: [evidence, event.id] })
      await tx.execute({ sql: 'UPDATE integration_payloads SET purge_after=? WHERE id=?', args: [now() + 86_400_000, event.id] })
      if (event.student_id) {
        await updateRevision(tx, event.student_id)
        await refreshHold(tx, event.student_id)
      }
    })
    return getBilling(owner, input.month)
  }

  /**
   * Records a refund or correction already made, consuming unapplied credit
   * first and then reopening invoices.
   * @param {string} owner The teacher.
   * @param {object} input paymentId, revision, actionId, month, amountAgorot and
   *   evidence.
   * @returns {Promise<object>} getBilling() afterwards.
   */
  async function reversePayment(owner, input) {
    requireRevision(input.revision)
    monthKey(input.month)
    requireId(input.actionId)
    requireMoney(input.amountAgorot)
    const reason = requireEvidence(input.evidence)
    await transaction(db, async tx => {
      const previous = await one(tx, 'SELECT * FROM payment_reversals WHERE owner_id=? AND action_id=?', [owner, input.actionId])
      if (previous) {
        if (previous.payment_id !== input.paymentId || previous.agorot !== input.amountAgorot || previous.reason !== reason) fail('Reversal action ID was reused.')
        return
      }
      const payment = await one(tx, 'SELECT * FROM payment_balances WHERE owner_id=? AND id=?', [owner, input.paymentId])
      if (!payment) fail('Payment not found.', 404)
      await student(tx, owner, payment.student_id, input.revision)
      if (input.amountAgorot > payment.net_agorot) fail('Reversal exceeds the remaining payment.')
      await tx.execute({ sql: 'INSERT INTO payment_reversals(id,owner_id,student_id,payment_id,agorot,action_id,reason) VALUES(?,?,?,?,?,?,?)', args: [id(), owner, payment.student_id, payment.id, input.amountAgorot, input.actionId, reason] })
      const unwind = Math.max(0, input.amountAgorot - (payment.net_agorot - payment.allocated_agorot))
      await reverseAllocations(tx, owner, payment.student_id, payment.id, unwind)
      await updateRevision(tx, payment.student_id)
      await refreshHold(tx, payment.student_id)
    })
    return getBilling(owner, monthKey(input.month))
  }

  /**
   * Changes an issued invoice's charge through a recorded adjustment; lowering
   * it below what was paid turns the difference into held credit.
   * @param {string} owner The teacher.
   * @param {object} input invoiceId, revision, actionId, month, chargeAgorot and
   *   evidence.
   * @returns {Promise<object>} getBilling() afterwards.
   */
  async function adjustInvoice(owner, input) {
    requireRevision(input.revision)
    monthKey(input.month)
    requireId(input.actionId)
    requireMoney(input.chargeAgorot, true)
    const reason = requireEvidence(input.evidence)
    await transaction(db, async tx => {
      const previous = await one(tx, 'SELECT * FROM invoice_adjustments WHERE owner_id=? AND id=?', [owner, input.actionId])
      if (previous) {
        if (previous.invoice_id !== input.invoiceId || previous.reason !== reason || previous.target_agorot !== input.chargeAgorot) fail('Adjustment action ID was reused.')
        return
      }
      // After the replay check, so a retry of an applied adjustment succeeds.
      await requireReviewedPrices(tx, owner)
      const bill = await one(tx, 'SELECT * FROM invoice_balances WHERE owner_id=? AND id=?', [owner, input.invoiceId])
      if (!bill) fail('Invoice not found.', 404)
      await student(tx, owner, bill.student_id, input.revision)
      let unwind = Math.max(0, bill.paid_agorot - input.chargeAgorot)
      if (unwind) {
        const allocations = await query(tx, `SELECT a.*,a.agorot+COALESCE((SELECT SUM(r.agorot) FROM payment_allocations r WHERE r.reverses_id=a.id),0) AS available
          FROM payment_allocations a WHERE a.invoice_id=? AND a.agorot>0 ORDER BY a.rowid DESC`, [bill.id])
        for (const a of allocations) {
          const take = Math.min(unwind, a.available)
          if (take > 0) {
            await tx.execute({ sql: 'INSERT INTO payment_allocations(id,owner_id,student_id,payment_id,invoice_id,agorot,reverses_id) VALUES(?,?,?,?,?,?,?)', args: [id(), owner, bill.student_id, a.payment_id, bill.id, -take, a.id] })
            unwind -= take
          }
        }
        if (unwind) fail('Cannot reconcile the invoice allocations.')
      }
      await tx.execute({ sql: 'INSERT INTO invoice_adjustments(id,owner_id,student_id,invoice_id,agorot,target_agorot,reason) VALUES(?,?,?,?,?,?,?)', args: [input.actionId, owner, bill.student_id, bill.id, input.chargeAgorot - bill.total_agorot, input.chargeAgorot, reason] })
      await tx.execute({ sql: 'UPDATE invoices SET version=version+1 WHERE id=?', args: [bill.id] })
      await updateRevision(tx, bill.student_id)
      await refreshHold(tx, bill.student_id)
    })
    return getBilling(owner, monthKey(input.month))
  }

  /**
   * Links another calendar name to a student, so a rename keeps its history.
   * @param {string} owner The teacher.
   * @param {object} input studentId, alias and month.
   * @returns {Promise<object>} getBilling() afterwards.
   */
  async function addAlias(owner, input) {
    monthKey(input.month)
    const alias = normalizeAlias(input.alias)
    if (!alias || alias.length > 160) fail('Invalid student alias.', 400)
    await transaction(db, async tx => {
      await student(tx, owner, input.studentId)
      const previous = await one(tx, 'SELECT student_id FROM student_aliases WHERE owner_id=? AND alias=?', [owner, alias])
      if (previous && previous.student_id !== input.studentId) fail('This name already belongs to another student. Review before merging billing history.')
      await tx.execute({ sql: 'INSERT INTO student_aliases(owner_id,alias,student_id) VALUES(?,?,?) ON CONFLICT DO NOTHING', args: [owner, alias, input.studentId] })
    })
    return getBilling(owner, monthKey(input.month))
  }

  /**
   * Unlinks a calendar name from a student, e.g. after a merge is undone, so
   * that name bills on its own again. Records already saved stay with the
   * student; a student always keeps at least one name.
   * @param {string} owner The teacher.
   * @param {object} input studentId, alias and month.
   * @returns {Promise<object>} getBilling() afterwards.
   */
  async function removeAlias(owner, input) {
    monthKey(input.month)
    const alias = normalizeAlias(input.alias)
    if (!alias) fail('Invalid student alias.', 400)
    await transaction(db, async tx => {
      await student(tx, owner, input.studentId)
      const linked = await one(tx, 'SELECT student_id FROM student_aliases WHERE owner_id=? AND alias=?', [owner, alias])
      if (!linked || linked.student_id !== input.studentId) fail('This name is not linked to this student.', 400)
      const { count } = await one(tx, 'SELECT COUNT(*) AS count FROM student_aliases WHERE owner_id=? AND student_id=?', [owner, input.studentId])
      if (count <= 1) fail('A student needs at least one calendar name.', 400)
      await tx.execute({ sql: 'DELETE FROM student_aliases WHERE owner_id=? AND alias=?', args: [owner, alias] })
    })
    return getBilling(owner, monthKey(input.month))
  }

  /**
   * Records debt from before the first saved month, once per student.
   * @param {string} owner The teacher.
   * @param {object} input studentId, revision, actionId, month, amountAgorot and
   *   evidence.
   * @returns {Promise<object>} getBilling() afterwards.
   */
  async function openingBalance(owner, input) {
    requireRevision(input.revision)
    requireId(input.actionId)
    requireMoney(input.amountAgorot)
    const evidence = requireEvidence(input.evidence)
    monthKey(input.month)
    await transaction(db, async tx => {
      await student(tx, owner, input.studentId)
      const previous = await one(tx, "SELECT * FROM invoices WHERE owner_id=? AND student_id=? AND month='0001-01'", [owner, input.studentId])
      if (previous) {
        if (previous.id === input.actionId && previous.charge_agorot === input.amountAgorot && previous.snapshot === evidence) return
        fail('An opening balance already exists. Adjust its original record instead.')
      }
      await student(tx, owner, input.studentId, input.revision)
      await tx.execute({ sql: "INSERT INTO invoices(id,owner_id,student_id,month,charge_agorot,source,snapshot) VALUES(?,?,?,'0001-01',?,'opening',?)", args: [input.actionId, owner, input.studentId, input.amountAgorot, evidence] })
      await updateRevision(tx, input.studentId)
    })
    return getBilling(owner, input.month)
  }

  /**
   * Imports links saved in the browser before the ledger. They hold
   * collection until reviewed and never create debt.
   * @param {string} owner The teacher.
   * @param {object} input month and entries (month, student, link,
   *   amountAgorot).
   * Entries that can never be stored are skipped, not refused, so one bad
   * leftover can't block the browser's import (and collection) forever.
   * @returns {Promise<{imported: number, entryIds: Array<string|null>, skipped: number[]}>}
   *   How many were read, each entry's ID (null when skipped) and the
   *   skipped entries' indexes.
   */
  async function importLegacy(owner, input) {
    monthKey(input.month)
    if (!Array.isArray(input.entries) || input.entries.length > 500) fail('Provide at most 500 historical links.', 400)
    const entries = []
    const entryIds = []
    const skipped = []
    for (const [index, entry] of input.entries.entries()) {
      const name = normalizeAlias(entry?.student)
      try {
        monthKey(entry?.month)
        requireMoney(entry?.amountAgorot)
        requireAliasName(name)
        if (typeof entry?.link !== 'string' || !entry.link.startsWith('https://') || entry.link.length > 2000) fail('Invalid historical link.', 400)
      } catch (err) {
        if (!(err instanceof ServiceError) || err.status !== 400) throw err
        skipped.push(index)
        entryIds.push(null)
        continue
      }
      const id = await digest([owner, name, entry.month, entry.link, entry.amountAgorot])
      entries.push({ ...entry, id })
      entryIds.push(id)
    }
    await transaction(db, async tx => {
      const aliases = await aliasMap(tx, owner)
      const existing = new Set((await query(tx, 'SELECT id FROM legacy_links WHERE owner_id=?', [owner])).map(row => row.id))
      const statements = []
      for (const entry of entries) {
        if (existing.has(entry.id)) continue
        const s = importedStudent(owner, normalizeAlias(entry.student), aliases, statements)
        statements.push({ sql: 'INSERT INTO legacy_links(id,owner_id,student_id,month,url,amount_agorot) VALUES(?,?,?,?,?,?)', args: [entry.id, owner, s.id, entry.month, entry.link, entry.amountAgorot] })
        statements.push({ sql: "UPDATE students SET hold=COALESCE(hold,'Historical payment link — check its payment/closure status in Grow.') WHERE id=?", args: [s.id] })
        existing.add(entry.id)
      }
      if (statements.length) await tx.batch(statements)
    })
    return { imported: entries.length, entryIds, skipped }
  }
  /**
   * Clears a historical link's hold after the teacher checked it in Grow.
   * @param {string} owner The teacher.
   * @param {object} input legacyId, month, evidence and providerClosed.
   * @returns {Promise<object>} getBilling() afterwards.
   */
  async function resolveLegacy(owner, input) {
    monthKey(input.month)
    const evidence = requireEvidence(input.evidence)
    if (input.providerClosed !== true) fail('Check the historical link is paid or closed in Grow first.', 400)
    await transaction(db, async tx => {
      const link = await one(tx, 'SELECT * FROM legacy_links WHERE owner_id=? AND id=?', [owner, input.legacyId])
      if (!link) fail('Historical link not found.', 404)
      if (link.reviewed) {
        if (link.evidence !== evidence) fail('This historical link was already reviewed with different evidence.')
        return
      }
      await student(tx, owner, link.student_id)
      await tx.execute({ sql: 'UPDATE legacy_links SET reviewed=1,evidence=? WHERE id=?', args: [evidence, link.id] })
      await updateRevision(tx, link.student_id)
      await refreshHold(tx, link.student_id)
    })
    return getBilling(owner, input.month)
  }

  /**
   * One payment-link request's state, for Make's operations.
   * @param {string} owner The teacher.
   * @param {string} requestId The ledger request.
   * @returns {Promise<object>} id, state, studentId and amountAgorot.
   */
  async function getRequest(owner, requestId) {
    requireId(requestId)
    const r = await one(db, 'SELECT id,state,student_id,amount_agorot FROM payment_requests WHERE owner_id=? AND id=?', [owner, requestId])
    if (!r) fail('Payment request not found.', 404)
    return { id: r.id, state: r.state, studentId: r.student_id, amountAgorot: r.amount_agorot }
  }
  /**
   * Records that a payment acknowledgement was checked in Make by hand.
   * @param {string} owner The teacher.
   * @param {object} input jobId, month and evidence.
   * @returns {Promise<object>} getBilling() afterwards.
   */
  async function resolveApproval(owner, input) {
    monthKey(input.month)
    const evidence = requireEvidence(input.evidence)
    await transaction(db, async tx => {
      const job = await one(tx, `SELECT j.id,e.id AS event_id FROM integration_jobs j JOIN payment_events e ON e.id=j.event_id
        JOIN payment_requests r ON r.id=e.request_id WHERE j.id=? AND r.owner_id=? AND j.operation='approve' AND e.state='confirmed'`, [input.jobId, owner])
      if (!job) fail('Acknowledgement job not found.', 404)
      await tx.execute({ sql: "UPDATE integration_jobs SET state='done',error=?,generation=generation+1,lease_until=0 WHERE id=?", args: [`Manually checked: ${evidence}`, job.id] })
      await scheduleResolvedPayloads(tx, now())
    })
    return getBilling(owner, input.month)
  }
  return { getBilling, saveMonth, claimRequest, completeRequest, deferRequest, unknownRequest, recordManual, confirmEvent, postEvent, resolveEvent, resolveApproval, closeRequest, reversePayment, adjustInvoice, addAlias, removeAlias, openingBalance, importLegacy, resolveLegacy, getRequest }
}
