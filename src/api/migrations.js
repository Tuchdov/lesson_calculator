import { transaction, query } from './db.js'

/**
 * Applies db/migrations in order inside one transaction, refusing to run
 * against a database whose applied migrations were changed.
 * @param {object} db The client.
 * @param {object[]} migrations version, sql and checksum each.
 * @returns {Promise<void>}
 */
export async function migrate(db, migrations) {
  return transaction(db, async tx => {
    await tx.execute('CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, checksum TEXT NOT NULL)')
    const applied = await query(tx, 'SELECT * FROM schema_migrations ORDER BY version')
    for (const row of applied) {
      const migration = migrations.find(m => m.version === row.version)
      if (!migration || migration.checksum !== row.checksum) throw new Error('Unknown or modified database migration. Refusing to continue.')
    }
    for (const migration of migrations) {
      if (applied.some(m => m.version === migration.version)) continue
      // 008 must reopen ambiguous reviews, but their provenance cannot be
      // inferred from equal evidence. Preserve the complete audit first.
      if (migration.version === 8) {
        await tx.executeMultiple(`CREATE TABLE IF NOT EXISTS payment_result_review_archive (
          result_id INTEGER PRIMARY KEY, request_id TEXT NOT NULL,
          evidence TEXT, reviewed_by TEXT, reviewed_at TEXT,
          archived_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT OR IGNORE INTO payment_result_review_archive(result_id,request_id,evidence,reviewed_by,reviewed_at)
        SELECT id,request_id,evidence,reviewed_by,reviewed_at FROM payment_request_results
        WHERE evidence IS NOT NULL OR reviewed_by IS NOT NULL OR reviewed_at IS NOT NULL;`)
      }
      await tx.executeMultiple(migration.sql)
      await tx.execute({ sql: 'INSERT INTO schema_migrations(version,checksum) VALUES(?,?)', args: [migration.version, migration.checksum] })
    }
  })
}
