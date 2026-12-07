import { billingRequest } from './billingClient.js'

/**
 * Browser-side batch call to /api/create-payment-link. Thin on purpose — the
 * real logic (auth, ledger claim, Make call, response validation) lives in
 * src/api/durablePaymentService.js and is covered by the db tests there; this
 * wrapper is glue that only a running app can exercise.
 * @param {Function} getAccessToken Supplies a valid Google access token.
 * @param {object[]} items billingClient.js paymentInput() for each student.
 * @param {string} owner The signed-in account the items belong to.
 * @returns {Promise<object[]>} One result per item, in order: `{state, link}`
 *   or `{state, error}`.
 */
export async function requestPaymentLinks(getAccessToken, items, owner) {
  const body = await billingRequest(getAccessToken, '/api/create-payment-link', { items }, { owner })
  if (!Array.isArray(body.results) || body.results.length !== items.length) throw new Error('Invalid batch response')
  return body.results
}

/**
 * Browser-side call that wraps a Grow link the teacher entered for one student
 * (paymentLinkService.js wrapAlternativeLink). Nothing is saved in Billing.
 * @param {Function} getAccessToken Supplies a valid Google access token.
 * @param {object} input alternativeLink plus the rowLink() fields (payer,
 *   phone, lesson student, profile, invoice text, lessons, preview photo).
 * @param {string} owner The signed-in account.
 * @returns {Promise<string>} The wrapped link to send.
 */
export async function requestAlternativeLink(getAccessToken, input, owner) {
  const body = await billingRequest(getAccessToken, '/api/create-payment-link', input, { owner })
  if (!isPublicLink(body.link)) throw new Error('Invalid link response')
  return body.link
}

// An https link, or http on localhost, which the server only returns for a
// sandbox BILLING_PUBLIC_ORIGIN (billingRuntime.js publicLinkOrigin).
function isPublicLink(link) {
  try {
    const url = new URL(link)
    return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  } catch {
    return false
  }
}
