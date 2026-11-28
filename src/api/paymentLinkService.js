import { isValidAmount, normalizePhoneForGrow, buildGrowDescription, DEFAULT_PAYMENT_PROFILE, isValidPaymentProfile, MAX_INVOICE_DESCRIPTION } from '../lib/payments.js'
import { validateIsraeliPhone } from '../lib/whatsapp.js'
import { buildInvoiceTitle, wrapPaymentLink } from '../lib/payRedirect.js'

import { ServiceError } from './serviceError.js'
import { verifyCaller } from './verifyCaller.js'
export { ServiceError } from './serviceError.js'

const MAX_STUDENT_NAME = 80

/**
 * Confirmed against the live Make scenario (T1): the webhook expects
 * {customer_name, student_name, amount, phone, description,
 * invoice_description, payment_profile, number_of_lessons?} (see
 * linkRequest) and, on success, returns {status: 1, err: {}, data:
 * {paymentLinkProcessId, paymentLinkProcessToken, url}}. Grow's amount is
 * shekels, sent as-is — no agorot conversion. The ledger path
 * (durablePaymentService.js) adds its request identifiers to the payload.
 * @param {object} options webhookUrl, apiKey, payload and fetchImpl.
 * @returns {Promise<{link: string, processId: string, processToken: string}>}
 *   The Grow payment link and its process identifiers.
 */
export async function callMakeWebhook({ webhookUrl, apiKey, payload, fetchImpl }) {
  let res
  try {
    const headers = { 'Content-Type': 'application/json' }
    if (apiKey) headers['x-make-apikey'] = apiKey
    res = await fetchImpl(webhookUrl, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(12000) })
  } catch {
    throw new ServiceError(502, 'Could not reach the payment service. Try again.', { retryable: true })
  }

  if (!res.ok) {
    throw new ServiceError(502, 'The payment service returned an error. Try again.', { retryable: true })
  }

  let body
  try {
    body = await res.json()
  } catch {
    throw new ServiceError(502, 'The payment service returned an unexpected response. Try again.', { retryable: true })
  }

  const link = body?.data?.url
  if (String(body?.status) !== '1' || typeof link !== 'string' || !link.startsWith('https://')) {
    throw new ServiceError(502, 'The payment service did not return a link. Try again.', { retryable: true })
  }

  return { link, processId: String(body.data.paymentLinkProcessId ?? ''), processToken: body.data.paymentLinkProcessToken ?? '' }
}

/**
 * Whether a lesson count is absent or a whole number of 0 or more.
 * @param {*} value The count from the request.
 * @returns {boolean} Whether it is valid.
 */
function validNumberOfLessons(value) {
  return value === undefined || (Number.isInteger(value) && value >= 0)
}

/**
 * Validates everything besides the amount that shapes a link and builds the
 * matching Make payload and WhatsApp preview title. Shared by the direct path
 * below and the billing ledger (durablePaymentService.js), so both send Grow
 * the same invoice.
 *
 * month is "YYYY-MM", used only to build the Hebrew description shown on Grow's
 * payment page — callers must pass summary.month, never a live month input (see
 * CalculatorPage.jsx / design decision 12).
 *
 * studentName is the payer (a child's parent), shown on Grow's payment page and
 * invoice; lessonStudent is whose lessons they are (the child), used for the
 * product line and the description's {student}. paymentProfile picks which
 * branch of the Make scenario runs (e.g. a student paying with Bit);
 * invoiceDescription is a per-student {student}/{month} template replacing the
 * default description. previewImage is the Settings photo shown in WhatsApp's
 * preview; one that isn't ours is dropped when the link is wrapped. All
 * optional so a cached older tab keeps working.
 * @param {object} input studentName, lessonStudent, phone, month,
 *   numberOfLessons, paymentProfile, invoiceDescription and previewImage.
 * @param {object} [options] maxName: the longest payer name accepted.
 * @returns {{payload: object, title: string, image: (string | undefined)}}
 *   The Make fields (no amount), the preview title and image.
 */
export function linkRequest({ studentName, phone, month, numberOfLessons, paymentProfile, invoiceDescription, lessonStudent, previewImage }, { maxName = MAX_STUDENT_NAME } = {}) {
  if (!phone || !validateIsraeliPhone(phone)) {
    throw new ServiceError(400, 'Invalid phone number.')
  }

  if (typeof studentName !== 'string' || !studentName.trim() || studentName.trim().length > maxName) {
    throw new ServiceError(400, 'Invalid name.')
  }
  if (lessonStudent != null && (typeof lessonStudent !== 'string' || lessonStudent.trim().length > MAX_STUDENT_NAME)) {
    throw new ServiceError(400, 'Invalid student name.')
  }
  const payer = studentName.trim()
  const student = lessonStudent?.trim() || payer

  if (!validNumberOfLessons(numberOfLessons)) {
    throw new ServiceError(400, 'Invalid number of lessons.')
  }

  if (paymentProfile != null && typeof paymentProfile !== 'string') {
    throw new ServiceError(400, 'Invalid payment profile.')
  }
  const profile = paymentProfile?.trim() || DEFAULT_PAYMENT_PROFILE
  if (!isValidPaymentProfile(profile)) {
    throw new ServiceError(400, 'Invalid payment profile.')
  }

  if (invoiceDescription != null && typeof invoiceDescription !== 'string') {
    throw new ServiceError(400, 'Invalid invoice description.')
  }
  const customDescription = invoiceDescription?.trim()
    ? buildGrowDescription(student, month, invoiceDescription)
    : ''
  if (customDescription.length > MAX_INVOICE_DESCRIPTION) {
    throw new ServiceError(400, 'Invoice description is too long.')
  }

  if (previewImage != null && typeof previewImage !== 'string') {
    throw new ServiceError(400, 'Invalid preview image.')
  }

  return {
    payload: {
      customer_name: payer,
      student_name: student,
      phone: normalizePhoneForGrow(phone),
      description: customDescription || buildGrowDescription(student, month),
      // Empty when the student uses the default wording, so the scenario can
      // tell a custom invoice apart.
      invoice_description: customDescription,
      payment_profile: profile,
      ...(numberOfLessons !== undefined ? { number_of_lessons: numberOfLessons } : {}),
    },
    title: buildInvoiceTitle(student, month, customDescription),
    image: previewImage || undefined,
  }
}

/**
 * Mints a payment link for the signed-in teacher without the billing ledger
 * (see linkRequest for the fields).
 *
 * With linkSecret and baseUrl set, the returned link is our /api/pay page (see
 * payRedirect.js) so WhatsApp's preview shows the invoice text; without them it
 * is the raw Grow link.
 * @param {object} request The invoice fields plus server config (see above).
 * @returns {Promise<{link: string}>} An object whose `link` is the link to send.
 */
export async function createPaymentLink({ accessToken, allowedEmail, clientId, fetchImpl = fetch, ...request }) {
  await verifyCaller(accessToken, { allowedEmail, clientId, fetchImpl })
  return createVerifiedLink({ ...request, fetchImpl })
}

/**
 * createPaymentLink after the caller is verified.
 * @param {object} request The invoice fields plus server config.
 * @returns {Promise<{link: string}>} The link to send.
 */
async function createVerifiedLink({ amount, webhookUrl, apiKey, linkSecret, baseUrl, fetchImpl, ...fields }) {
  if (!isValidAmount(amount)) {
    throw new ServiceError(400, 'Invalid amount.')
  }

  const { payload, title, image } = linkRequest(fields)

  if (!webhookUrl) {
    throw new ServiceError(500, 'Payment service is not configured.')
  }

  const { link } = await callMakeWebhook({ webhookUrl, apiKey, payload: { ...payload, amount }, fetchImpl })

  return { link: await wrapPaymentLink({ growUrl: link, title, image, baseUrl, secret: linkSecret }) }
}

/**
 * Authenticate once, then keep each item's failure independent.
 * @param {object} options items (createPaymentLink fields each) plus auth and
 *   server config.
 * @returns {Promise<{results: object[]}>} One `{link}` or `{error, retryable}`
 *   per item, in input order.
 */
export async function createPaymentLinks({ items, accessToken, allowedEmail, clientId, webhookUrl, apiKey, linkSecret, baseUrl, fetchImpl = fetch }) {
  await verifyCaller(accessToken, { allowedEmail, clientId, fetchImpl })
  if (!Array.isArray(items) || items.length < 1 || items.length > 40) {
    throw new ServiceError(400, 'Provide between 1 and 40 payment requests.')
  }
  const results = new Array(items.length)
  let index = 0
  /**
   * Takes the next item until none are left.
   * @returns {Promise<void>}
   */
  async function worker() {
    while (index < items.length) {
      const i = index++
      try {
        results[i] = await createVerifiedLink({ ...items[i], webhookUrl, apiKey, linkSecret, baseUrl, fetchImpl })
      } catch (err) {
        results[i] = { error: err instanceof ServiceError ? err.message : 'Unexpected server error.', retryable: !!err.retryable }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, items.length) }, worker))
  return { results }
}
