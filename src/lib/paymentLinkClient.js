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
