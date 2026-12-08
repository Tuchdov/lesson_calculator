import { timingSafeEqual } from 'node:crypto'
import { createDatabase, one, query } from '../src/api/db.js'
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
    autoConfirm: env.GROW_AUTO_CONFIRM === 'true',
  }
}
// The minimum schema this code needs (db/migrations). Settings never touch
// the Grow link checks, so they keep working until 012 is applied.
const SETTINGS_SCHEMA = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
const REQUIRED_SCHEMA = [...SETTINGS_SCHEMA, 12]

/**
 * The database, once its migrations support this code. Settings need only this;
 * billing also needs runtime()'s environment check.
 * @param {number[]} required The migration versions the caller needs.
 * @returns {Promise<object>} The libSQL client.
 */
async function migratedDatabase(required) {
  // One client per database URL, reused across requests in a warm function.
  if (databaseUrl !== process.env.TURSO_DATABASE_URL) {
    database = createDatabase({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN })
    databaseUrl = process.env.TURSO_DATABASE_URL
  }
  let versions
  try {
    versions = new Set((await query(database, 'SELECT version FROM schema_migrations')).map(row => row.version))
  } catch (error) {
    if (/no such table: (?:main\.)?schema_migrations\b/i.test(error.message)) {
      throw new ServiceError(503, 'Run the billing database migrations before using Billing.')
    }
    throw new ServiceError(503, 'The billing database is temporarily unavailable. Try again.', { retryable: true })
  }
  if (!required.every(version => versions.has(version))) throw new ServiceError(503, 'Unsupported billing database version. Run the billing database migrations.')
  return database
}

/**
 * The teacher's settings store. Works before Grow/Make are set up and in any
 * billing mode, since settings don't move money.
 * @returns {Promise<{settings: object}>} The settings repository.
 */
export async function storageRuntime() {
  return { settings: createSettingsRepository(await migratedDatabase(SETTINGS_SCHEMA)) }
}

export async function runtime() {
  await migratedDatabase(REQUIRED_SCHEMA)
  const options = config()
  let control
  try {
    control = await one(database, 'SELECT environment,merchant FROM billing_control WHERE id=1')
  } catch {
    throw new ServiceError(503, 'The billing database is temporarily unavailable. Try again.', { retryable: true })
  }
  if (control?.environment !== options.environment || control?.merchant !== options.merchant) throw new ServiceError(503, 'Billing database belongs to another environment/merchant or has not been configured.')
  const repository = createBillingRepository(database, options)
  return { repository, events: createPaymentEvents(database, { ...options, postEvent: repository.postEvent }), options }
}

export function publicLinkOrigin(linkSecret) {
  if (!linkSecret) return undefined
  try {
    const value = process.env.BILLING_PUBLIC_ORIGIN
    const url = new URL(value)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.origin === value && (url.protocol === 'https:' || (local && url.protocol === 'http:' && process.env.GROW_ENVIRONMENT === 'sandbox'))) return url.origin
  } catch {
    // Report the setting name without echoing its value.
  }
  throw new ServiceError(503, 'Set BILLING_PUBLIC_ORIGIN to the deployment origin before wrapping payment links.')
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
