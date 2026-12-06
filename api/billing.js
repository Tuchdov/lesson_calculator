import { caller, endpoint, publicLinkOrigin, runtime } from '../server/billingRuntime.js'
import { presentBilling } from '../src/api/durablePaymentService.js'
import { ServiceError } from '../src/api/serviceError.js'

/**
 * GET /api/billing?month= reads the teacher's balances; POST runs one named
 * ledger action. Reusable links come back wrapped like newly prepared ones.
 */
export default endpoint(['GET', 'POST'], async req => {
  const owner = await caller(req)
  const { repository, options } = await runtime()
  const linkOptions = { linkSecret: options.linkSecret, baseUrl: publicLinkOrigin(options.linkSecret) }
  if (req.method === 'GET') return presentBilling(await repository.getBilling(owner, req.query?.month), linkOptions)
  const actions = {
    saveMonth: repository.saveMonth,
    recordManual: repository.recordManual,
    confirmEvent: repository.confirmEvent,
    resolveEvent: repository.resolveEvent,
    resolveApproval: repository.resolveApproval,
    closeRequest: repository.closeRequest,
    reversePayment: repository.reversePayment,
    adjustInvoice: repository.adjustInvoice,
    addAlias: repository.addAlias,
    removeAlias: repository.removeAlias,
    openingBalance: repository.openingBalance,
    importLegacy: repository.importLegacy,
    resolveLegacy: repository.resolveLegacy,
  }
  if (!Object.hasOwn(actions, req.body?.action)) throw new ServiceError(400, 'Unknown billing action.')
  if (req.body.action === 'saveMonth' && (!req.body.batchId || !Array.isArray(req.body.entries)
    || req.body.entries.some(entry => entry?.studentId !== null && typeof entry?.studentId !== 'string'))) {
    throw new ServiceError(400, 'Reload and review the month before saving. Each invoice must identify the reviewed student.')
  }
  return presentBilling(await actions[req.body.action](owner, req.body), linkOptions)
})
