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
 * Grow payment notifications: intake, matching to link requests, and the
 * acknowledgement jobs run against Make.
 * @param {object} db A libSQL client (db.js).
 * @param {object} options environment, merchant, payloadKey, operationsUrl,
 *   apiKey, approvalReplaySafe, fetchImpl and now.
 * @returns {object} receive and runJobs.
 */
export function createPaymentEvents(db, { environment, merchant, payloadKey, operationsUrl, apiKey, approvalReplaySafe = false, fetchImpl = fetch, now = Date.now }) {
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
    const payload = {}
    for (const field of REPLAY_FIELDS) {
      const value = data[field]
      if (value !== undefined && value !== null) {
        if (!['string', 'number'].includes(typeof value) || String(value).length > 1000) fail('Invalid notification field.', 400)
        payload[field] = value
      }
    }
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
      if (previous) {
        // A trusted redelivery replaces the anonymous payload as well as its intake state.
        const trustedPayload = await seal(payload, payloadKey, previous.id)
        await tx.execute({ sql: 'UPDATE payment_events SET forwarding_authenticated=1,state=?,request_id=? WHERE id=?', args: [request ? 'reported' : 'quarantined', request?.id ?? null, previous.id] })
        await tx.execute({ sql: 'UPDATE integration_payloads SET ciphertext=?,expires_at=?,purge_after=NULL,purged_at=NULL WHERE id=?', args: [trustedPayload, now() + 7 * DAY, previous.id] })
        await tx.execute({ sql: "INSERT INTO integration_jobs(id,operation,event_id) VALUES(?,'verify',?) ON CONFLICT(operation,event_id) DO UPDATE SET state='pending',error=NULL", args: [id(), previous.id] })
      } else {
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
   * Runs up to four due jobs within the function's time budget, then expires
   * and purges payloads that are no longer needed.
   * @returns {Promise<{processed: number}>} How many jobs ran.
   */
  async function runJobs() {
    const started = now()
    let processed = 0
    for (; processed < 4 && now() - started < 18_000; processed++) {
      const job = await claimJob()
      if (!job) break
      if (job.state !== 'running') continue
      const event = await one(db, 'SELECT * FROM payment_events WHERE id=?', [job.event_id])
      if (job.operation === 'verify') {
        // No documented authenticity check yet. Approval is acknowledgement, not verification.
        await finish(job, event.state === 'confirmed' ? 'done' : 'needs_review', event.state === 'confirmed' ? null : 'Check this transaction in Grow and confirm it in Billing.')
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
      const purge = await query(tx, `SELECT p.id FROM integration_payloads p WHERE p.ciphertext IS NOT NULL AND p.purge_after<=?
        AND NOT EXISTS(SELECT 1 FROM integration_jobs j WHERE j.event_id=p.id AND j.state!='done')`, [now()])
      for (const p of purge) await tx.execute({ sql: 'UPDATE integration_payloads SET ciphertext=NULL,purged_at=? WHERE id=?', args: [now(), p.id] })
    })
    return { processed }
  }
  return { receive, runJobs }
}
