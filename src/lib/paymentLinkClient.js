/**
 * Browser-side call to /api/create-payment-link. Thin on purpose — the real
 * logic (auth, Make call, response validation) lives in
 * src/api/paymentLinkService.js and is covered by deno test there; this wrapper
 * is glue that only a running app can exercise.
 * @param {Function} getAccessToken Supplies a valid Google access token.
 * @param {object} invoice studentName (payer), lessonStudent, phone, amount,
 *   month, numberOfLessons, paymentProfile, invoiceDescription and
 *   previewImage.
 * @returns {Promise<string>} The payment link; throws with `retryable` and
 *   `status` on failure.
 */
export async function requestPaymentLink(getAccessToken, { studentName, phone, amount, month, numberOfLessons, paymentProfile, invoiceDescription, lessonStudent, previewImage, alternativeLink }) {
  const token = await getAccessToken()
  const res = await fetch('/api/create-payment-link', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ studentName, phone, amount, month, numberOfLessons, paymentProfile, invoiceDescription, lessonStudent, previewImage, alternativeLink }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(body.error || `Request failed (${res.status})`)
    err.retryable = !!body.retryable
    err.status = res.status
    throw err
  }
  return body.link
}
