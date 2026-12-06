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
    // 008 must reopen ambiguous reviews, but their provenance cannot be
    // inferred from equal evidence. 011 (idempotent) archives the complete
    // audit, so it runs first on upgrades that haven't applied 008 yet.
    const archive = migrations.find(m => m.version === 11)
    for (const migration of migrations) {
      if (applied.some(m => m.version === migration.version)) continue
      if (migration.version === 8) {
        if (!archive) throw new Error('Migration 008 needs 011 to archive payment reviews first.')
        await tx.executeMultiple(archive.sql)
      }
      await tx.executeMultiple(migration.sql)
      await tx.execute({ sql: 'INSERT INTO schema_migrations(version,checksum) VALUES(?,?)', args: [migration.version, migration.checksum] })
    }
  })
}
