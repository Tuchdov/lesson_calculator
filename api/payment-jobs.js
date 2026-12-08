import { endpoint, requireSecret, runtime } from '../server/billingRuntime.js'

export default endpoint(['POST'], async req => {
  requireSecret(req, 'PAYMENT_JOBS_SECRET', 'x-payment-jobs-secret')
  const { events } = await runtime()
  // Sweep first, so payments it confirms are approved in the same run. A
  // failed sweep must not stop approvals and payload expiry.
  const sweep = await events.sweepOpenLinks().catch(error => {
    console.error('Grow link sweep failed', error)
    return { checked: 0, confirmed: 0, failed: true }
  })
  return { ...await events.runJobs(), sweep }
})
