import { isValidAmount, normalizePhoneForGrow, buildGrowDescription, DEFAULT_PAYMENT_PROFILE, isValidPaymentProfile, MAX_INVOICE_DESCRIPTION } from '../lib/payments.js'
import { validateIsraeliPhone } from '../lib/whatsapp.js'
import { buildInvoiceTitle, wrapPaymentLink } from '../lib/payRedirect.js'

const TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo'
const MAX_STUDENT_NAME = 80

// Carries an HTTP status and a retryable flag through to the thin Vercel
// adapter, so the UI can tell "sign in again" apart from "try again".
export class ServiceError extends Error {
  constructor(status, message, { retryable = false } = {}) {
    super(message)
    this.status = status
    this.retryable = retryable
  }
}

/**
 * Identity is read from Google's answer, never from the request body — the
 * caller cannot claim to be anyone by changing what it sends.
 * @param {string} accessToken The caller's Google access token.
 * @param {object} options allowedEmail, clientId and fetchImpl.
 * @returns {Promise<void>} Resolves for the allowed account; throws
 *   ServiceError otherwise.
 */
export async function verifyCaller(accessToken, { allowedEmail, clientId, fetchImpl }) {
  if (!accessToken) throw new ServiceError(401, 'Sign in again.')

  let res
  try {
    res = await fetchImpl(`${TOKENINFO_URL}?access_token=${encodeURIComponent(accessToken)}`)
  } catch {
    throw new ServiceError(503, 'Could not reach Google. Try again.', { retryable: true })
  }

  let data
  try {
    data = await res.json()
  } catch {
    throw new ServiceError(401, 'Sign in again.')
  }

  if (!res.ok || !data.email || !data.aud) {
    throw new ServiceError(401, 'Sign in again.')
  }

  const expiresIn = Number(data.expires_in)
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new ServiceError(401, 'Sign in again.')
  }

  if (data.aud !== clientId) {
    throw new ServiceError(403, 'Not authorized.')
  }

  if (data.email !== allowedEmail) {
    throw new ServiceError(403, 'Not authorized.')
  }
}

/**
 * Confirmed against the live Make scenario (T1): the webhook expects
 * {customer_name, student_name, amount, phone, description,
 * invoice_description, payment_profile, number_of_lessons?} (see
 * createPaymentLink) and, on success, returns {status: 1, err: {}, data:
 * {paymentLinkProcessId, paymentLinkProcessToken, url}}. Grow's amount is
 * shekels, sent as-is — no agorot conversion.
 * @param {object} options webhookUrl, apiKey, payload and fetchImpl.
 * @returns {Promise<string>} The Grow payment link.
 */
async function callMakeWebhook({ webhookUrl, apiKey, payload, fetchImpl }) {
  let res
  try {
    const headers = { 'Content-Type': 'application/json' }
    if (apiKey) headers['x-make-apikey'] = apiKey
    res = await fetchImpl(webhookUrl, { method: 'POST', headers, body: JSON.stringify(payload) })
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
  if (typeof link !== 'string' || !link.startsWith('https://')) {
    throw new ServiceError(502, 'The payment service did not return a link. Try again.', { retryable: true })
  }

  return link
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
 * month is "YYYY-MM", used only to build the Hebrew description shown on Grow's
 * payment page — callers must pass summary.month, never a live month input (see
 * CalculatorPage.jsx / design decision 12).
 *
 * studentName is the payer (a child's parent), shown on Grow's payment page and
 * invoice; lessonStudent is whose lessons they are (the child), used for the
 * product line and the description's {student}. paymentProfile picks which
 * branch of the Make scenario runs (e.g. a student paying with Bit);
 * invoiceDescription is a {student}/{month}/{lessons} template replacing the
 * built-in description. previewImage is the Settings photo shown in WhatsApp's
 * preview; one that isn't ours is dropped. All optional so a cached older tab
 * keeps working.
 *
 * With linkSecret and baseUrl set, the returned link is our /api/pay page (see
 * payRedirect.js) so WhatsApp's preview shows the invoice text; without them it
 * is the raw Grow link.
 * @param {object} request The invoice fields plus server config (see above).
 * @returns {Promise<{link: string}>} An object whose `link` is the link to send.
 */
export async function createPaymentLink({
  accessToken,
  studentName,
  phone,
  amount,
  month,
  numberOfLessons,
  paymentProfile,
  invoiceDescription,
  lessonStudent,
  previewImage,
  alternativeLink,
  allowedEmail,
  clientId,
  webhookUrl,
  apiKey,
  linkSecret,
  baseUrl,
  fetchImpl = fetch,
}) {
  await verifyCaller(accessToken, { allowedEmail, clientId, fetchImpl })

  if (!isValidAmount(amount)) {
    throw new ServiceError(400, 'Invalid amount.')
  }

  if (!phone || !validateIsraeliPhone(phone)) {
    throw new ServiceError(400, 'Invalid phone number.')
  }

  if (typeof studentName !== 'string' || !studentName.trim() || studentName.trim().length > MAX_STUDENT_NAME) {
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
    ? buildGrowDescription(student, month, invoiceDescription, numberOfLessons)
    : ''
  if (customDescription.length > MAX_INVOICE_DESCRIPTION) {
    throw new ServiceError(400, 'Invoice description is too long.')
  }

  if (alternativeLink != null) {
    if (typeof alternativeLink !== 'string' || !/^https:\/\/pay\.grow\.link\/[A-Za-z0-9~_-]{1,200}$/.test(alternativeLink)) {
      throw new ServiceError(400, 'Invalid Grow link.')
    }
    if (!linkSecret || !baseUrl) throw new ServiceError(500, 'Payment link preview is not configured.')
    return { link: await wrapPaymentLink({ growUrl: alternativeLink, title: buildInvoiceTitle(student, month, customDescription), image: previewImage, baseUrl, secret: linkSecret }) }
  }

  if (!webhookUrl) {
    throw new ServiceError(500, 'Payment service is not configured.')
  }

  const link = await callMakeWebhook({
    webhookUrl,
    apiKey,
    payload: {
      customer_name: payer,
      student_name: student,
      amount,
      phone: normalizePhoneForGrow(phone),
      description: customDescription || buildGrowDescription(student, month),
      // Empty when the student uses the default wording, so the scenario can
      // tell a custom invoice apart.
      invoice_description: customDescription,
      payment_profile: profile,
      ...(numberOfLessons !== undefined ? { number_of_lessons: numberOfLessons } : {}),
    },
    fetchImpl,
  })

  return {
    link: await wrapPaymentLink({
      growUrl: link,
      title: buildInvoiceTitle(student, month, customDescription),
      image: previewImage,
      baseUrl,
      secret: linkSecret,
    }),
  }
}
