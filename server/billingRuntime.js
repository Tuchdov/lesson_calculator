import { timingSafeEqual } from 'node:crypto'
import { createDatabase, one } from '../src/api/db.js'
import { createBillingRepository } from '../src/api/billingRepository.js'
import { createPaymentEvents } from '../src/api/paymentEvents.js'
import { createSettingsRepository } from '../src/api/settingsRepository.js'
import { ServiceError } from '../src/api/serviceError.js'
import { verifyCaller } from '../src/api/verifyCaller.js'

let database
let databaseUrl
export function config() {
  const env = process.env
  return {
    mode: env.BILLING_MODE || 'shadow', environment: env.GROW_ENVIRONMENT, merchant: env.GROW_MERCHANT_ID,
    payloadKey: env.PAYMENT_PAYLOAD_KEY, operationsUrl: env.MAKE_OPERATIONS_WEBHOOK_URL, apiKey: env.MAKE_API_KEY,
    webhookUrl: env.MAKE_WEBHOOK_URL, linkSecret: env.PAY_LINK_SECRET, approvalReplaySafe: env.GROW_APPROVAL_REPLAY_SAFE === 'true',
  }
}
// The minimum schema this code needs (db/migrations).
const SCHEMA_VERSION = 4

/**
 * The database, once its migrations support this code. Settings need only this;
 * billing also needs runtime()'s environment check.
 * @returns {Promise<object>} The libSQL client.
 */
async function migratedDatabase() {
  // One client per database URL, reused across requests in a warm function.
  if (databaseUrl !== process.env.TURSO_DATABASE_URL) {
    database = createDatabase({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN })
    databaseUrl = process.env.TURSO_DATABASE_URL
  }
  let version
  try { version = await one(database, 'SELECT MAX(version) AS version FROM schema_migrations') } catch {
    throw new ServiceError(503, 'Run the billing database migrations before using Billing.')
  }
  if (!(version?.version >= SCHEMA_VERSION)) throw new ServiceError(503, 'Unsupported billing database version. Run the billing database migrations.')
  return database
}

/**
 * The teacher's settings store. Works before Grow/Make are set up and in any
 * billing mode, since settings don't move money.
 * @returns {Promise<{settings: object}>} The settings repository.
 */
export async function storageRuntime() {
  return { settings: createSettingsRepository(await migratedDatabase()) }
}

export async function runtime() {
  await migratedDatabase()
  const options = config()
  const control = await one(database, 'SELECT environment,merchant FROM billing_control WHERE id=1')
  if (control?.environment !== options.environment || control?.merchant !== options.merchant) throw new ServiceError(503, 'Billing database belongs to another environment/merchant or has not been configured.')
  return { repository: createBillingRepository(database, options), events: createPaymentEvents(database, options), options }
}

/**
 * Links point back at whichever deployment minted them.
 * @param {object} req The Vercel request.
 * @returns {string | undefined} The https origin.
 */
export function requestOrigin(req) {
  const host = req.headers['x-forwarded-host'] || req.headers.host
  return host ? `https://${host}` : undefined
}

export async function caller(req) {
  const authorization = req.headers.authorization || ''
  const owner = await verifyCaller(authorization.startsWith('Bearer ') ? authorization.slice(7) : null, {
    allowedEmail: process.env.ALLOWED_EMAIL, clientId: process.env.VITE_GOOGLE_CLIENT_ID,
  })
  const expectedOwner = req.headers['x-billing-owner']
  if (expectedOwner !== undefined && expectedOwner !== owner) throw new ServiceError(409, 'Account changed. Reload Billing before continuing.')
  return owner
}

export function requireSecret(req, environmentName, headerName) {
  const expected = process.env[environmentName]
  if (!expected || expected.length < 32) throw new ServiceError(503, 'Integration authentication is not configured.')
  const actual = req.headers[headerName]
  if (typeof actual !== 'string' || actual.length > 1000) throw new ServiceError(401, 'Invalid integration credentials.')
  const a = Buffer.from(actual)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new ServiceError(401, 'Invalid integration credentials.')
}

export function endpoint(methods, work) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    if (!methods.includes(req.method)) {
      res.setHeader('Allow', methods.join(', '))
      return res.status(405).json({ error: 'Method not allowed' })
    }
    try {
      return res.status(200).json(await work(req))
    } catch (err) {
      if (!(err instanceof ServiceError)) return res.status(500).json({ error: 'Billing could not complete this action. Refresh or review its status before retrying.', retryable: !!err.retryable })
      // A refused settings save carries the newer copy, so the browser can reload it.
      return res.status(err.status).json({ error: err.message, retryable: !!err.retryable, ...(err.current !== undefined ? { current: err.current } : {}) })
    }
  }
}
