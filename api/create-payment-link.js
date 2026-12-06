import { caller, endpoint, publicLinkOrigin, runtime } from '../server/billingRuntime.js'
import { prepareDurableLink, prepareDurableBatch } from '../src/api/durablePaymentService.js'

/**
 * POST /api/create-payment-link: prepares one link, or a batch of `items`,
 * through the billing ledger for the signed-in teacher
 * (durablePaymentService.js).
 */
export default endpoint(['POST'], async req => {
  const deadline = Date.now() + 58_000
  const owner = await caller(req) // Exactly once for the whole batch.
  const { repository, options } = await runtime()
  const linkOptions = { ...options, deadline, baseUrl: publicLinkOrigin(options.linkSecret) }
  return Array.isArray(req.body?.items)
    ? prepareDurableBatch(repository, owner, req.body.items, linkOptions)
    : prepareDurableLink(repository, owner, req.body, linkOptions)
})
