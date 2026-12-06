import { ServiceError } from './serviceError.js'
import { callMakeWebhook, linkRequest } from './paymentLinkService.js'
import { hasFullName, linkInputs } from '../lib/payments.js'
import { wrapPaymentLink } from '../lib/payRedirect.js'

const MAX_PREVIEW_IMAGE = 500
const DISPATCH_RESERVE_MS = 17_000
const CLAIM_RESERVE_MS = 23_000

function deferred() {
  return { state: 'deferred', retryable: true, error: 'Payment preparation paused before contacting Grow. Retry with the same details.' }
}

/**
 * The link to send: our signed /api/pay page when configured (payRedirect.js),
 * so WhatsApp's preview shows the invoice text, else the Grow link. The ledger
 * keeps the raw Grow link, which Make's result callback is compared against.
 * @param {string} growUrl The stored Grow link.
 * @param {object} details title and image saved with the request.
 * @param {object} options linkSecret and baseUrl.
 * @returns {Promise<string>} The link.
 */
function presentLink(growUrl, { title, image }, { linkSecret, baseUrl }) {
  return wrapPaymentLink({ growUrl, title, image, baseUrl, secret: linkSecret })
}

/**
 * Billing data as the browser sees it: each reusable link wrapped like a newly
 * prepared one (presentLink).
 * @param {object} billing repository.getBilling() output, or any action result.
 * @param {object} options linkSecret and baseUrl.
 * @returns {Promise<object>} The same data with wrapped links.
 */
export async function presentBilling(billing, options) {
  if (!Array.isArray(billing?.students)) return billing
  const students = await Promise.all(billing.students.map(async student => {
    const request = student.request
    if (!request?.link) return student
    return { ...student, request: { ...request, link: await presentLink(request.link, request, options) } }
  }))
  return { ...billing, students }
}

/**
 * Prepares one student's link through the ledger: the request is claimed (and
 * the amount fixed from saved invoices) before Make is called, so a retry or a
 * second tab can never mint a second link. The invoice wording, profile and
 * preview come from the same validation as the direct path (linkRequest).
 * @param {object} repository The billing repository.
 * @param {string} owner The verified teacher.
 * @param {object} input studentId, requestId, revision, month and the
 *   linkRequest fields.
 * @param {object} options webhookUrl, apiKey, linkSecret, baseUrl, fetchImpl.
 * @returns {Promise<object>} id, state, link (when ready) and amountAgorot.
 */
export async function prepareDurableLink(repository, owner, input, { webhookUrl, apiKey, linkSecret, baseUrl, fetchImpl = fetch, now = Date.now, deadline = now() + 60_000 }) {
  if (!input?.studentId || !input.requestId || !Number.isSafeInteger(input.revision)) {
    throw new ServiceError(400, 'Reload this page before preparing a payment link. Billing now requires a saved invoice and its revision.')
  }
  if (now() + CLAIM_RESERVE_MS >= deadline) return deferred()
  if (typeof input?.studentName !== 'string' || input.studentName.length > 160 || !hasFullName(input.studentName)) throw new ServiceError(400, 'Enter a full customer name.')
  if (input.previewImage != null && (typeof input.previewImage !== 'string' || input.previewImage.length > MAX_PREVIEW_IMAGE)) throw new ServiceError(400, 'Invalid preview image.')
  const { payload, title, image } = linkRequest(input, { maxName: 160 })
  if (!webhookUrl || !apiKey) throw new ServiceError(503, 'Payment integration is not configured.')
  const inputs = linkInputs({ payerName: input.studentName, phone: input.phone, lessonStudent: input.lessonStudent, paymentProfile: input.paymentProfile, invoiceDescription: input.invoiceDescription, numberOfLessons: input.numberOfLessons })
  const details = { title, image: image ?? null, inputs }
  const request = await repository.claimRequest(owner, input, details)
  const present = async (link, saved = request) => link && presentLink(link, { title: saved.link_title ?? title, image: saved.link_image ?? image }, { linkSecret, baseUrl })
  if (!request.dispatch) return { id: request.id, state: request.state, link: request.state === 'ready' ? await present(request.url) : null, amountAgorot: request.amount_agorot }
  if (now() + DISPATCH_RESERVE_MS >= deadline) {
    if (await repository.deferRequest(request.id)) return deferred()
    throw new ServiceError(409, 'Refresh Billing and review this payment request.')
  }
  let saved
  try {
    const result = await callMakeWebhook({ webhookUrl, apiKey, fetchImpl, payload: {
      version: 1, request_id: request.id, amount_agorot: request.amount_agorot,
      billing_reference: request.id,
      ...payload,
      amount: request.amount_agorot / 100,
    } })
    saved = await repository.completeRequest(request.id, { ...result, amountAgorot: request.amount_agorot })
  } catch {
    // Even an invalid result may follow a successful provider creation.
    await repository.unknownRequest(request.id)
    throw new ServiceError(409, 'Payment result is uncertain. Refresh Billing or resolve this request in Grow; do not create another link.')
  }
  return {
    id: request.id, state: saved.state, link: saved.link ? await present(saved.link, details) : null,
    amountAgorot: request.amount_agorot, ...(saved.state !== 'ready' ? { error: saved.reason ?? 'Review this payment request before sending a link.' } : {}),
  }
}

/**
 * prepareDurableLink for up to 40 students, six at a time, stopping new
 * dispatches before the serverless deadline. Each item fails independently.
 * @param {object} repository The billing repository.
 * @param {string} owner The verified teacher.
 * @param {object[]} items prepareDurableLink inputs.
 * @param {object} options prepareDurableLink options, plus `now` for tests.
 * @returns {Promise<{results: object[]}>} One result per item, in order.
 */
export async function prepareDurableBatch(repository, owner, items, options) {
  if (!Array.isArray(items) || !items.length || items.length > 40) throw new ServiceError(400, 'Provide 1–40 payment requests.')
  const results = []
  const now = options.now ?? Date.now
  const deadline = options.deadline ?? now() + 60_000
  let index = 0
  /**
   * Takes the next item until none are left or the deadline passes.
   * @returns {Promise<void>}
   */
  async function worker() {
    while (index < items.length) {
      const i = index++
      try { results[i] = await prepareDurableLink(repository, owner, items[i], { ...options, now, deadline }) } catch (error) {
        results[i] = { error: error instanceof ServiceError ? error.message : 'Request needs review.', state: 'error', retryable: !!error.retryable }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, 6) }, worker))
  return { results }
}
