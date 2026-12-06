import { sha256Hex } from './userSettings.js'

/**
 * One authenticated call to a billing endpoint, pinned to the account the page
 * was loaded for (X-Billing-Owner), so a switched account can't act on it.
 * @param {Function} getAccessToken Supplies a valid Google access token.
 * @param {string} path The endpoint.
 * @param {object} [body] JSON body; omitted for a GET.
 * @param {object} [options] signal and owner.
 * @returns {Promise<object>} The response body; throws with the server's
 *   error, its `status` and the response `body`.
 */
export async function billingRequest(getAccessToken, path, body, { signal, owner } = {}) {
  // `notSent` marks a failure before the request left, so it can't have applied.
  if (!owner) throw Object.assign(new Error('Sign in to load Billing.'), { notSent: true })
  let token
  try { token = await getAccessToken() } catch (err) {
    throw Object.assign(err instanceof Error ? err : new Error('Sign in again to continue.', { cause: err }), { notSent: true })
  }
  if (signal?.aborted) throw Object.assign(new DOMException('Request cancelled.', 'AbortError'), { notSent: true })
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST', signal,
    headers: { Authorization: `Bearer ${token}`, 'X-Billing-Owner': owner, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  let data
  try { data = await response.json() } catch (cause) {
    if (response.ok) throw Object.assign(new Error('The server response could not be verified. Refresh and retry.', { cause }), { retryable: true })
    data = {}
  }
  if (!response.ok) throw Object.assign(new Error(data?.error || `Billing request failed (${response.status}).`), { status: response.status, body: data, retryable: data?.retryable === true })
  return data
}

/**
 * Stable for a retried payment request, including when storage is denied.
 * Legacy stored IDs remain usable for already reserved requests.
 * @param {string} owner The signed-in account.
 * @param {object} input The payment request, without its ID.
 * @param {Storage} [storage] Defaults to localStorage.
 * @returns {Promise<string>} The opaque request ID.
 */
export async function durableRequestId(owner, input, storage) {
  const address = await sha256Hex(JSON.stringify([owner, input]))
  try {
    const previous = (storage ?? globalThis.localStorage)?.getItem(`vocalCalc:billingRequest:${address}`)
    if (previous) return previous
  } catch {
    // Storage denial still leaves a deterministic request identity.
  }
  const fields = Object.entries(input).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  return sha256Hex(JSON.stringify([owner, fields]))
}

/**
 * The ledger request for one student's link. `link` carries what shapes the
 * Grow invoice besides the amount (payer, lesson student, profile, invoice
 * text, lesson count, preview photo); the amount comes from saved invoices on
 * the server.
 * @param {string} owner The signed-in account.
 * @param {object} student The billing student (id, revision).
 * @param {string} month Month key of the calculation.
 * @param {object} link studentName (payer), phone, lessonStudent,
 *   paymentProfile, invoiceDescription, numberOfLessons and previewImage.
 * @returns {Promise<object>} The request, with its durable requestId.
 */
export async function paymentInput(owner, student, month, link) {
  const input = { studentId: student.id, month, revision: student.revision, studentName: link.studentName, phone: link.phone }
  for (const field of ['lessonStudent', 'paymentProfile', 'invoiceDescription', 'numberOfLessons', 'previewImage']) {
    if (link[field] != null && link[field] !== '') input[field] = link[field]
  }
  return { ...input, requestId: await durableRequestId(owner, input) }
}
