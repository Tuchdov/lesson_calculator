import { caller, endpoint, storageRuntime } from '../server/billingRuntime.js'
import { ServiceError } from '../src/api/serviceError.js'

/**
 * GET /api/settings reads the teacher's settings and per-month invoice
 * choices; POST runs one named action (settingsRepository.js). Needs only the
 * database and the Google sign-in, not live billing.
 */
export default endpoint(['GET', 'POST'], async req => {
  const owner = await caller(req)
  const { settings } = await storageRuntime()
  if (req.method === 'GET') return settings.getAll(owner)
  const actions = {
    saveSettings: settings.saveSettings,
    setChoice: settings.setChoice,
    importLocal: settings.importLocal,
    mergeChoices: settings.mergeChoices,
    acknowledgePriceReview: settings.acknowledgePriceReview,
  }
  if (!Object.hasOwn(actions, req.body?.action)) throw new ServiceError(400, 'Unknown settings action.')
  return actions[req.body.action](owner, req.body)
})
