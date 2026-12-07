import { caller, endpoint, publicLinkOrigin, runtime } from '../server/billingRuntime.js'
import { prepareDurableLink, prepareDurableBatch } from '../src/api/durablePaymentService.js'
import { wrapAlternativeLink } from '../src/api/paymentLinkService.js'

/**
 * POST /api/create-payment-link: prepares one link, or a batch of `items`,
 * through the billing ledger for the signed-in teacher
 * (durablePaymentService.js). A body with `alternativeLink` instead wraps a
 * Grow link the teacher entered, outside the ledger (wrapAlternativeLink).
 */
export default endpoint(['POST'], async req => {
  const deadline = Date.now() + 58_000
  const owner = await caller(req) // Exactly once for the whole batch.
  if (req.body?.alternativeLink != null) {
    const linkSecret = process.env.PAY_LINK_SECRET
    return wrapAlternativeLink(req.body, { linkSecret, baseUrl: publicLinkOrigin(linkSecret) })
  }
  const { repository, options } = await runtime()
  const linkOptions = { ...options, deadline, baseUrl: publicLinkOrigin(options.linkSecret) }
  return Array.isArray(req.body?.items)
    ? prepareDurableBatch(repository, owner, req.body.items, linkOptions)
    : prepareDurableLink(repository, owner, req.body, linkOptions)
})
