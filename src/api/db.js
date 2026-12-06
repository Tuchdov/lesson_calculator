import { createClient } from '@libsql/client'
import { ServiceError } from './serviceError.js'

// Server-only: callers supply environment values; never import from React code.
/**
 * A libSQL client for the billing database (Turso, or a local file in tests).
 * @param {object} options url and authToken.
 * @returns {object} The client; throws a 503 when unconfigured.
 */
export function createDatabase({ url, authToken }) {
  if (!url) throw new ServiceError(503, 'Billing database is not configured.')
  return createClient({ url, authToken, intMode: 'number' })
}

/**
 * Runs work in one transaction, committing only if it succeeds.
 * @param {object} db The client.
 * @param {Function} work Receives the transaction.
 * @param {string} [mode] "write" or "read".
 * @returns {Promise<*>} What work returned.
 */
export async function transaction(db, work, mode = 'write') {
  const tx = await db.transaction(mode)
  try {
    const result = await work(tx)
    await tx.commit()
    return result
  } finally {
    tx.close()
  }
}

/**
 * Every row a statement returns.
 * @param {object} db The client or transaction.
 * @param {string} sql The statement.
 * @param {Array} [args] Its arguments.
 * @returns {Promise<object[]>} The rows.
 */
export async function query(db, sql, args = []) {
  return (await db.execute({ sql, args })).rows
}

/**
 * The first row a statement returns.
 * @param {object} db The client or transaction.
 * @param {string} sql The statement.
 * @param {Array} [args] Its arguments.
 * @returns {Promise<object | null>} The row, or null.
 */
export async function one(db, sql, args = []) {
  return (await query(db, sql, args))[0] ?? null
}
