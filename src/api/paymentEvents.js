import { ServiceError } from './serviceError.js'
import { requestsForProcess } from './paymentResultMatching.js'
import { transaction, one, query } from './db.js'
import { digest, id, fail } from './billingRepository.js'
import { toAgorot } from '../lib/billing.js'
import { scheduleResolvedPayloads } from './payloadRetention.js'

const REPLAY_FIELDS = ['transactionId', 'transactionToken', 'transactionTypeId', 'paymentType', 'sum', 'firstPaymentSum', 'periodicalPaymentSum', 'paymentsNum', 'allPaymentsNum', 'paymentDate', 'asmachta', 'description', 'fullName', 'payerPhone', 'payerEmail', 'cardSuffix', 'cardType', 'cardTypeCode', 'cardBrand', 'cardBrandCode', 'cardExp', 'processId', 'processToken', 'paymentLinkProcessId', 'paymentLinkProcessToken']
const DAY = 86_400_000

/**
 * The AES-GCM key for stored notification payloads.
 * @param {string} secret PAYMENT_PAYLOAD_KEY, 32 base64 bytes.
 * @returns {Promise<CryptoKey>} The key; throws a 503 when misconfigured.
 */
async function encryptionKey(secret) {
  let bytes
  try { bytes = Uint8Array.from(atob(secret), c => c.charCodeAt(0)) } catch { fail('Payment payload key is not configured correctly.', 503) }
  if (bytes.length !== 32) fail('Payment payload key must contain 32 base64-encoded bytes.', 503)
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

/**
 * Encrypts a payload, bound to its record by `context`.
 * @param {object} data The payload.
 * @param {string} secret PAYMENT_PAYLOAD_KEY.
 * @param {string} context The record id.
 * @returns {Promise<string>} base64 IV and ciphertext.
 */
async function seal(data, secret, context) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(context) }, await encryptionKey(secret), new TextEncoder().encode(JSON.stringify(data)))
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(ciphertext)))
}

/**
 * Decrypts a payload sealed for the same record.
 * @param {string} data seal() output.
 * @param {string} secret PAYMENT_PAYLOAD_KEY.
 * @param {string} context The record id.
 * @returns {Promise<object>} The payload.
 */
async function unseal(data, secret, context) {
  const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(context) }, await encryptionKey(secret), bytes.slice(12))
  return JSON.parse(new TextDecoder().decode(plain))
}

/**
 * The allowlisted replay fields of a Grow transaction, for the approval call.
 * @param {object} data The notification or link record transaction.
 * @returns {object} The fields to seal; throws on a malformed value.
 */
function replayPayload(data) {
  const payload = {}
  for (const field of REPLAY_FIELDS) {
    const value = data[field]
    if (value !== undefined && value !== null) {
      if (!['string', 'number'].includes(typeof value) || String(value).length > 1000) fail('Invalid notification field.', 400)
      payload[field] = value
    }
  }
  return payload
}

/**
 * A Grow sum in agorot, or null when it is not a valid amount.
 * @param {unknown} sum The sum as Grow sent it.
 * @returns {number | null} Agorot.
 */
function agorotOf(sum) {
  try { return toAgorot(sum) } catch { return null }
}

/**
 * Every transaction on a Grow payment link record.
 * @param {object} link Get Payment Link Info data.
 * @returns {object[]} Its transactions, across the link's processes.
 */
function transactionsOf(link) {
  return (Array.isArray(link?.paymentLinkTransactions) ? link.paymentLinkTransactions : [])
    .flatMap(process => Array.isArray(process?.transactions) ? process.transactions : [])
    .filter(t => t && typeof t === 'object')
    .map(t => ({ paymentLinkProcessId: link.paymentLinkProcessId, ...t }))
}

/**
 * Grow payment notifications: intake, matching to link requests, and the
 * acknowledgement jobs run against Make.
 * @param {object} db A libSQL client (db.js).
 * @param {object} options environment, merchant, payloadKey, operationsUrl,
 *   apiKey, approvalReplaySafe, autoConfirm, postEvent (the repository's),
 *   fetchImpl and now.
 * @returns {object} receive, runJobs and sweepOpenLinks.
 */
export function createPaymentEvents(db, { environment, merchant, payloadKey, operationsUrl, apiKey, approvalReplaySafe = false, autoConfirm = false, postEvent, fetchImpl = fetch, now = Date.now }) {
  // Authentication is supplied by the adapter after checking the forwarding secret.
  /**
   * Stores one Grow notification and holds the student's collection until it is
   * confirmed. Unauthenticated deliveries are quarantined.
   * @param {object} body The notification.
   * @param {object} [options] authenticated: whether forwarding was verified.
   * @returns {Promise<{received: boolean}>} Acknowledgement.
   */
  async function receive(body, { authenticated = false } = {}) {
    authenticated = authenticated === true
    if (!body || JSON.stringify(body).length > 32768) fail('Invalid notification size.', 400)
    const data = body.data
    if (String(body.status) !== '1' || !data || typeof data !== 'object') fail('Invalid Grow notification envelope.', 400)
    const processId = String(data.paymentLinkProcessId ?? '').trim()
    const transactionId = String(data.transactionId ?? '').trim()
    const status = String(data.statusCode ?? '').trim()
    if (!/^[\w-]{1,100}$/.test(processId) || !/^[\w-]{1,100}$/.test(transactionId) || !/^\d{1,4}$/.test(status)) fail('Missing Grow transaction identifiers.', 400)
    let amount
    try { amount = toAgorot(data.sum) } catch { fail('Invalid notification amount.', 400) }
    if (!amount) fail('Invalid notification amount.', 400)
    const supported = (data.allPaymentsNum === undefined || Number(data.allPaymentsNum) === 1) && (data.paymentType === undefined || Number(data.paymentType) === 2) && (data.currency === undefined || data.currency === 'ILS')
    const fingerprint = await digest([processId, transactionId, status, amount, supported, String(data.transactionToken ?? ''), String(data.paymentDate ?? '')])
    const eventId = id()
    const payload = replayPayload(data)
    const encrypted = await seal(payload, payloadKey, eventId)
    return transaction(db, async tx => {
      const previous = await one(tx, "SELECT * FROM payment_events WHERE provider='grow' AND environment=? AND merchant=? AND fingerprint=?", [environment, merchant, fingerprint])
      if (previous && (previous.forwarding_authenticated || !authenticated || ['confirmed', 'dismissed'].includes(previous.state))) {
        if (!['confirmed', 'dismissed'].includes(previous.state)) await tx.execute({ sql: "INSERT INTO integration_jobs(id,operation,event_id) VALUES(?,'verify',?) ON CONFLICT(operation,event_id) DO NOTHING", args: [id(), previous.id] })
        return { received: true, duplicate: true }
      }
      const matches = authenticated ? await requestsForProcess(tx, environment, merchant, processId) : []
      const request = matches.length === 1 ? matches[0] : null
      // Anonymous quarantine cannot consume authenticated request or orphan capacity.
      const count = await one(tx, `SELECT COUNT(*) AS n FROM payment_events WHERE environment=? AND merchant=? AND forwarding_authenticated=? AND ${request ? 'request_id=?' : "request_id IS NULL AND state='quarantined'"}`, request ? [environment, merchant, authenticated ? 1 : 0, request.id] : [environment, merchant, authenticated ? 1 : 0])
      if (count.n >= (request ? 100 : 250)) fail('Notification intake needs review. Please retry later.', 429)
      // A reformatted redelivery of a transaction already confirmed adds no money and no hold.
      const settled = autoConfirm && request && await one(tx, `SELECT payment_id FROM payment_events WHERE request_id=? AND transaction_id=? AND amount_agorot=?
        AND status_code=? AND supported=? AND state='confirmed' LIMIT 1`, [request.id, transactionId, amount, status, supported ? 1 : 0])
      if (previous && settled) {
        await tx.execute({ sql: "UPDATE payment_events SET forwarding_authenticated=1,state='confirmed',request_id=?,payment_id=? WHERE id=?", args: [request.id, settled.payment_id, previous.id] })
        await tx.execute({ sql: 'UPDATE integration_payloads SET purge_after=? WHERE id=?', args: [now() + DAY, previous.id] })
        await tx.execute({ sql: "UPDATE integration_jobs SET state='done',error=NULL,generation=generation+1,lease_until=0 WHERE operation='verify' AND event_id=?", args: [previous.id] })
        return { received: true, duplicate: true }
      }
      if (previous) {
        // A trusted redelivery replaces the anonymous payload as well as its intake state.
        const trustedPayload = await seal(payload, payloadKey, previous.id)
        await tx.execute({ sql: 'UPDATE payment_events SET forwarding_authenticated=1,state=?,request_id=? WHERE id=?', args: [request ? 'reported' : 'quarantined', request?.id ?? null, previous.id] })
        await tx.execute({ sql: 'UPDATE integration_payloads SET ciphertext=?,expires_at=?,purge_after=NULL,purged_at=NULL WHERE id=?', args: [trustedPayload, now() + 7 * DAY, previous.id] })
        await tx.execute({ sql: "INSERT INTO integration_jobs(id,operation,event_id) VALUES(?,'verify',?) ON CONFLICT(operation,event_id) DO UPDATE SET state='pending',error=NULL", args: [id(), previous.id] })
      } else {
        if (settled) {
          await tx.execute({ sql: "INSERT INTO payment_events(id,environment,merchant,fingerprint,process_id,transaction_id,status_code,amount_agorot,state,request_id,supported,forwarding_authenticated,payment_id) VALUES(?,?,?,?,?,?,?,?,'confirmed',?,?,1,?)", args: [eventId, environment, merchant, fingerprint, processId, transactionId, status, amount, request.id, supported ? 1 : 0, settled.payment_id] })
          await tx.execute({ sql: 'INSERT INTO integration_payloads(id,ciphertext,expires_at,purge_after) VALUES(?,?,?,?)', args: [eventId, encrypted, now() + 7 * DAY, now() + DAY] })
          return { received: true, duplicate: true }
        }
        await tx.execute({ sql: 'INSERT INTO payment_events(id,environment,merchant,fingerprint,process_id,transaction_id,status_code,amount_agorot,state,request_id,supported,forwarding_authenticated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', args: [eventId, environment, merchant, fingerprint, processId, transactionId, status, amount, request ? 'reported' : 'quarantined', request?.id ?? null, supported ? 1 : 0, authenticated ? 1 : 0] })
        await tx.execute({ sql: 'INSERT INTO integration_payloads(id,ciphertext,expires_at) VALUES(?,?,?)', args: [eventId, encrypted, now() + 7 * DAY] })
        await tx.execute({ sql: "INSERT INTO integration_jobs(id,operation,event_id) VALUES(?,'verify',?)", args: [id(), eventId] })
      }
      if (request) await tx.execute({ sql: "UPDATE students SET hold='Payment reported — check Grow before collecting again.' WHERE id=?", args: [request.student_id] })
      return { received: true }
    })
  }

  /**
   * Leases the next due job (or an expired lease). A reclaimed approval goes to
   * review unless replay is known to be safe.
   * @returns {Promise<object | null>} The job, or null when none is due.
   */
  async function claimJob() {
    return transaction(db, async tx => {
      const job = await one(tx, `SELECT j.* FROM integration_jobs j JOIN payment_events e ON e.id=j.event_id WHERE e.environment=? AND e.merchant=? AND
        ((j.state='pending' AND j.next_attempt<=?) OR (j.state='running' AND j.lease_until<=?)) ORDER BY j.rowid LIMIT 1`, [environment, merchant, now(), now()])
      if (!job) return null
      // A reclaimed approval may already have reached Grow. Only replay after proving it safe.
      const state = job.operation === 'approve' && job.state === 'running' ? 'needs_review' : 'running'
      const leaseUntil = now() + 30_000
      await tx.execute({ sql: 'UPDATE integration_jobs SET state=?,generation=generation+1,attempts=attempts+1,lease_until=?,error=? WHERE id=?', args: [state, leaseUntil, state === 'needs_review' ? 'Approval outcome unknown. Check Grow before replay.' : null, job.id] })
      return { ...job, state, lease_until: leaseUntil, attempts: job.attempts + 1, generation: job.generation + 1 }
    })
  }
  /**
   * Ends a job's lease, unless a newer worker owns it.
   * @param {object} job The claimed job.
   * @param {string} state Its next state.
   * @param {string | null} [error] Why it needs review.
   * @param {boolean} [retry] Whether it will run again.
   * @returns {Promise<void>}
   */
  async function finish(job, state, error = null, retry = false) {
    return transaction(db, async tx => {
      const result = await tx.execute({ sql: 'UPDATE integration_jobs SET state=?,error=?,next_attempt=?,lease_until=0 WHERE id=? AND generation=? AND state=\'running\' AND lease_until>?', args: [state, error, now() + Math.min(60 * 60_000, 60_000 * 2 ** job.attempts), job.id, job.generation, now()] })
      if (!result.rowsAffected) return false
      if (state === 'done') await scheduleResolvedPayloads(tx, now())
      if (!retry && state === 'needs_review') await tx.execute({ sql: 'UPDATE integration_payloads SET purge_after=NULL WHERE id=?', args: [job.event_id] })
      return true
    })
  }
  /**
   * Asks Grow, through Make, what a payment link shows. Callers pass the
   * process token from the ledger, never from a report, so a forged report can
   * only be confirmed by a real Grow payment.
   * @param {string} jobId Echoed back by Make to pair the reply.
   * @param {string} processId The link's process ID.
   * @param {string} processToken The link's process token, from the ledger.
   * @returns {Promise<object>} Grow's link record; throws when the lookup failed.
   */
  async function fetchLink(jobId, processId, processToken) {
    const response = await fetchImpl(operationsUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-make-apikey': apiKey }, signal: AbortSignal.timeout(4000),
      body: JSON.stringify({ version: 1, action: 'lookup', jobId, data: { paymentLinkProcessId: processId, paymentLinkProcessToken: processToken } }),
    })
    const body = await response.json()
    if (!response.ok || body?.version !== 1 || body.action !== 'lookup' || body.jobId !== jobId || String(body.link?.paymentLinkProcessId) !== processId) throw new Error('Lookup failed')
    return body.link
  }

  /**
   * Whether Grow's link record shows a reported payment paid in full for its
   * ready request.
   * @param {object} event The reported payment.
   * @param {object} request Its request: state and amount_agorot.
   * @param {object} link fetchLink() output.
   * @param {string} source How the lookup was triggered, for the evidence.
   * @returns {{evidence?: string, error?: string}} Evidence, or why not.
   */
  function paidInFull(event, request, link, source) {
    const paid = transactionsOf(link).find(t => String(t?.transactionId) === event.transaction_id)
    const sum = agorotOf(paid?.sum)
    if (!paid || String(paid.statusCode) !== '2' || sum !== event.amount_agorot || Number(paid.allPaymentsNum) !== 1 || Number(paid.paymentType) !== 2
      || (paid.currency !== undefined && paid.currency !== 'ILS') || String(paid.paymentLinkProcessId) !== event.process_id) {
      return { error: 'Grow does not show this payment as paid in full on this link. Check it in Grow.' }
    }
    if (request.state !== 'ready' || request.amount_agorot !== event.amount_agorot) return { error: 'Check this transaction in Grow and confirm it in Billing.' }
    const date = typeof paid.paymentDate === 'string' && /^[\d/.-]{1,20}$/.test(paid.paymentDate) ? ` on ${paid.paymentDate}` : ''
    return { paid, evidence: `Verified automatically in Grow (${source}): transaction ${event.transaction_id}, paid ${event.amount_agorot / 100} ILS${date}.` }
  }

  /**
   * Checks a newly reported payment against the request's own link in Grow.
   * @param {object} job The running verify job.
   * @param {object} event The reported payment.
   * @returns {Promise<{evidence?: string, owner?: string, error?: string, retry?: boolean}>}
   *   Evidence and owner when Grow shows exactly this payment, otherwise why not.
   */
  async function lookUpInGrow(job, event) {
    const unverified = 'Check this transaction in Grow and confirm it in Billing.'
    if (event.state !== 'reported' || !event.request_id || event.status_code !== '2' || !event.supported) return { error: unverified }
    // A late or reformatted report of a transaction already confirmed adds no money; settle it.
    const settled = await one(db, `SELECT r.owner_id FROM payment_events e JOIN payment_requests r ON r.id=e.request_id
      WHERE e.request_id=? AND e.transaction_id=? AND e.amount_agorot=? AND e.state='confirmed' LIMIT 1`, [event.request_id, event.transaction_id, event.amount_agorot])
    if (settled) return { owner: settled.owner_id, evidence: `Duplicate report of Grow transaction ${event.transaction_id}, already confirmed.`, settled: true }
    const r = await one(db, `SELECT r.owner_id,r.state,r.amount_agorot,p.process_token FROM payment_requests r
      JOIN payment_request_results p ON p.request_id=r.id AND p.process_id=? WHERE r.id=? ORDER BY p.id LIMIT 1`, [event.process_id, event.request_id])
    if (!r || r.state !== 'ready' || r.amount_agorot !== event.amount_agorot) return { error: unverified }
    let link
    try { link = await fetchLink(job.id, event.process_id, r.process_token) } catch {
      return { error: 'Grow lookup failed. Check this transaction in Grow and confirm it in Billing.', retry: true }
    }
    return { owner: r.owner_id, ...paidInFull(event, r, link, 'payment link lookup via Make') }
  }

  /**
   * Asks Grow about the ready links checked least recently, so payments whose
   * notification never arrived, or was left for review, are still found. A
   * paid transaction is recorded as a report from Grow's own data and
   * confirmed by the same rule as a notification.
   * @param {object} [options] budgetMs and limit.
   * @returns {Promise<{checked: number, confirmed: number}>} Links asked about
   *   and payments confirmed.
   */
  async function sweepOpenLinks({ budgetMs = 8_000, limit = 10 } = {}) {
    if (!autoConfirm || !operationsUrl || !apiKey || !postEvent) return { checked: 0, confirmed: 0 }
    const started = now()
    const requests = await query(db, `SELECT id,owner_id,process_id,process_token FROM payment_requests
      WHERE provider='grow' AND environment=? AND merchant=? AND state='ready' AND holds_slot=1 AND process_id IS NOT NULL AND process_token IS NOT NULL
      ORDER BY COALESCE(grow_checked_at,0),rowid LIMIT ?`, [environment, merchant, limit])
    let checked = 0
    let confirmed = 0
    let failures = 0
    for (const r of requests) {
      // Two failures in a row mean Make or Grow is unavailable; the next run retries.
      if (now() - started > budgetMs || failures >= 2) break
      // Stamped first, so a link whose lookup keeps failing moves behind the others.
      await db.execute({ sql: 'UPDATE payment_requests SET grow_checked_at=? WHERE id=?', args: [now(), r.id] })
      let link
      try {
        link = await fetchLink(`sweep:${r.id}`, r.process_id, r.process_token)
        failures = 0
      } catch {
        failures++
        continue
      }
      checked++
      // The requested amount first, so partial payments cannot crowd out a full one.
      const requested = await one(db, 'SELECT amount_agorot FROM payment_requests WHERE id=?', [r.id])
      // Approval needs the transaction token; without it, leave the payment to its notification.
      const candidates = transactionsOf(link).filter(t => String(t.statusCode) === '2' && String(t.paymentLinkProcessId) === r.process_id && t.transactionToken)
        .map(t => ({ t, full: agorotOf(t.sum) === requested.amount_agorot })).sort((a, b) => b.full - a.full).slice(0, 10)
      for (const { t } of candidates) {
        if (now() - started > budgetMs) break
        const known = await query(db, `SELECT * FROM payment_events WHERE provider='grow' AND environment=? AND merchant=?
          AND process_id=? AND transaction_id=? ORDER BY rowid`, [environment, merchant, r.process_id, String(t.transactionId)])
        // A dismissed or confirmed transaction was settled, however Grow formats it now.
        if (known.some(e => e.state === 'dismissed' || e.state === 'confirmed')) continue
        // Prefer the notification's own report and replay payload.
        let event = known.find(e => e.state === 'reported' && e.request_id === r.id && e.supported && e.status_code === '2' && e.amount_agorot === agorotOf(t.sum))
        try {
          if (!event) {
            await receive({ status: '1', data: t }, { authenticated: true })
            event = await one(db, `SELECT * FROM payment_events WHERE provider='grow' AND environment=? AND merchant=? AND request_id=?
              AND process_id=? AND transaction_id=? AND state='reported' AND supported=1 AND status_code='2' AND amount_agorot=? ORDER BY rowid LIMIT 1`, [environment, merchant, r.id, r.process_id, String(t.transactionId), agorotOf(t.sum)])
          }
        } catch { continue }
        const request = event && await one(db, 'SELECT state,amount_agorot FROM payment_requests WHERE id=?', [r.id])
        const check = event ? paidInFull(event, request, link, 'daily payment link check via Make') : {}
        if (!check.evidence) continue
        try {
          await refreshPayload(event.id, check.paid)
          await postEvent(r.owner_id, { eventId: event.id, evidence: check.evidence, requireReady: true })
          confirmed++
        } catch { /* left for the teacher */ }
      }
    }
    return { checked, confirmed }
  }

  /**
   * Replaces a reported payment's replay payload with Grow's own record of the
   * transaction before it is confirmed automatically, so approval replays
   * verified fields even when the notification's payload expired or differed.
   * A resolved report keeps its payload and retention.
   * @param {string} eventId The reported payment.
   * @param {object} data The link record transaction.
   * @returns {Promise<void>}
   */
  async function refreshPayload(eventId, data) {
    const sealed = await seal(replayPayload(data), payloadKey, eventId)
    await db.execute({ sql: `UPDATE integration_payloads SET ciphertext=?,expires_at=?,purge_after=NULL,purged_at=NULL
      WHERE id=? AND EXISTS(SELECT 1 FROM payment_events WHERE id=? AND state='reported')`, args: [sealed, now() + 7 * DAY, eventId, eventId] })
  }

  /**
   * Runs up to four due jobs within the function's time budget, then expires
   * and purges payloads that are no longer needed.
   * @param {object} [options] budgetMs: when to stop claiming jobs.
   * @returns {Promise<{processed: number}>} How many jobs ran.
   */
  async function runJobs({ budgetMs = 18_000 } = {}) {
    const started = now()
    let processed = 0
    for (; processed < 4 && now() - started < budgetMs; processed++) {
      const job = await claimJob()
      if (!job) break
      if (job.state !== 'running') continue
      const event = await one(db, 'SELECT * FROM payment_events WHERE id=?', [job.event_id])
      if (job.operation === 'verify') {
        // Grow notifications are unsigned. Only Grow's own record of the link confirms a payment.
        if (event.state === 'confirmed') {
          await finish(job, 'done')
          continue
        }
        const lookup = autoConfirm && operationsUrl && apiKey && postEvent ? await lookUpInGrow(job, event) : { error: 'Check this transaction in Grow and confirm it in Billing.' }
        if (lookup.evidence) {
          // Posting marks this job done.
          try {
            if (lookup.paid) await refreshPayload(event.id, lookup.paid)
            await postEvent(lookup.owner, { eventId: event.id, evidence: lookup.evidence, requireReady: !lookup.settled })
            continue
          } catch (error) {
            lookup.error = error instanceof ServiceError ? `${error.message} Check this transaction in Grow.` : 'Automatic confirmation failed. Check this transaction in Grow and confirm it in Billing.'
          }
        }
        const retry = !!lookup.retry && job.attempts < 3
        await finish(job, retry ? 'pending' : 'needs_review', lookup.error, retry)
        continue
      }
      const payload = await one(db, 'SELECT * FROM integration_payloads WHERE id=?', [job.event_id])
      if (!payload?.ciphertext || payload.expires_at <= now()) {
        await finish(job, 'needs_review', 'Replay payload unavailable or expired. Reconcile in Grow.')
        continue
      }
      if (event.state !== 'confirmed' || !operationsUrl || !apiKey) {
        await finish(job, 'needs_review', 'Approval integration is not configured or payment is unconfirmed.')
        continue
      }
      let data
      try { data = await unseal(payload.ciphertext, payloadKey, payload.id) } catch {
        await finish(job, 'needs_review', 'Cannot decrypt approval payload. Restore the payload key.')
        continue
      }
      const call = JSON.stringify({ version: 1, action: 'approve', jobId: job.id, data })
      if (payload.expires_at <= now() || job.lease_until <= now()) {
        await finish(job, 'needs_review', 'Replay payload or lease expired before dispatch. Reconcile in Grow.')
        continue
      }
      try {
        const response = await fetchImpl(operationsUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-make-apikey': apiKey }, body: call, signal: AbortSignal.timeout(4000) })
        const body = await response.json()
        if (!response.ok || body?.version !== 1 || body.action !== 'approve' || body.jobId !== job.id || body.approved !== true) throw new Error('Approval outcome unknown')
      } catch {
        const retry = approvalReplaySafe && job.attempts < 5 && now() + 60_000 * 2 ** job.attempts < payload.expires_at
        await finish(job, retry ? 'pending' : 'needs_review', 'Approval did not return a confirmed result. Check Grow before replay.', retry)
        continue
      }
      // An acknowledged payment must never enter the provider failure branch.
      // Try the guarded local commit again while this worker still owns the lease.
      for (let attempt = 0; attempt < 3 && now() < job.lease_until; attempt++) {
        try {
          await finish(job, 'done')
          break
        } catch {
          if (attempt === 2) throw new ServiceError(503, 'Approval acknowledged in Make. Local confirmation is unavailable. Reconcile the job before replaying.')
        }
      }
    }
    // Expiration never silently discards an unresolved payload.
    await transaction(db, async tx => {
      await tx.execute({ sql: "UPDATE integration_jobs SET state='needs_review',error='Replay payload expired. Reconcile in Grow.' WHERE (state='pending' OR (state='running' AND lease_until<=?)) AND event_id IN (SELECT id FROM integration_payloads WHERE expires_at<=?)", args: [now(), now()] })
      await tx.execute({ sql: `UPDATE integration_payloads SET ciphertext=NULL,purged_at=? WHERE ciphertext IS NOT NULL AND purge_after<=?
        AND NOT EXISTS(SELECT 1 FROM integration_jobs j WHERE j.event_id=integration_payloads.id AND j.state!='done')`, args: [now(), now()] })
    })
    return { processed }
  }
  return { receive, runJobs, sweepOpenLinks }
}
