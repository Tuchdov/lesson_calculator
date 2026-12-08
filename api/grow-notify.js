import { endpoint, requireSecret, runtime } from '../server/billingRuntime.js'

export default endpoint(['POST'], async req => {
  // Direct Grow delivery remains unverified; forwarding authenticates that hop only.
  const authenticated = !!process.env.MAKE_NOTIFY_SECRET
  if (authenticated || req.headers['x-make-notify-secret'] !== undefined) requireSecret(req, 'MAKE_NOTIFY_SECRET', 'x-make-notify-secret')
  const { events, options } = await runtime()
  const received = await events.receive(req.body, { authenticated })
  // Check the payment in Grow now rather than at the next scheduled run, well
  // within Make's 30s timeout. The receipt is already stored, so a failure
  // here only defers it.
  if (options.autoConfirm && authenticated) await events.runJobs({ budgetMs: 8_000 }).catch(error => console.error('Payment jobs after notification failed', error))
  return received
})
