import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase, one, query } from '../../src/api/db.js'
import { migrate } from '../../src/api/migrations.js'
import { readMigrations } from '../../scripts/migrate.js'
import { createBillingRepository } from '../../src/api/billingRepository.js'
import { createSettingsRepository } from '../../src/api/settingsRepository.js'
import { createPaymentEvents } from '../../src/api/paymentEvents.js'
import { prepareDurableLink, prepareDurableBatch, presentBilling } from '../../src/api/durablePaymentService.js'
import { readPaymentLink } from '../../src/lib/payRedirect.js'
import { linkInputs } from '../../src/lib/payments.js'

const owner = 'teacher@example.com'
const options = { environment: 'sandbox', merchant: 'test-merchant', mode: 'live', apiKey: 'test-api-key', payloadKey: Buffer.alloc(32, 7).toString('base64') }
async function setup(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'lesson-ledger-'))
  const db = createDatabase({ url: `file:${join(directory, 'billing.db')}` })
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
  await migrate(db, await readMigrations())
  await db.execute("UPDATE billing_control SET mode='normal',signed_off_at=CURRENT_TIMESTAMP")
  const repo = createBillingRepository(db, { ...options, ...overrides })
  return { directory, db, repo, events: createPaymentEvents(db, { ...options, postEvent: repo.postEvent, ...overrides }) }
}
async function save(repo, month = '2026-08', amount = 30000, student = 'Alice Smith') {
  const billing = await repo.saveMonth(owner, { month, entries: [{ student, chargeAgorot: amount, version: null }] })
  return billing.students.find(s => s.name === student)
}
function input(s, overrides = {}) {
  return { studentId: s.id, requestId: crypto.randomUUID(), revision: s.revision, month: '2026-08', phone: '0501234567', studentName: 'Alice Smith', ...overrides }
}
const result = { link: 'https://pay.example/link', processId: 'process123', processToken: 'secret-token', amountAgorot: 30000 }
function notification(overrides = {}) {
  return { status: '1', data: { paymentLinkProcessId: result.processId, transactionId: 'transaction123', transactionToken: 'txn-secret', statusCode: '2', status: 'שולם', sum: '300', paymentDate: '1/8/26', ...overrides } }
}
async function ready(repo, s, overrides = {}) {
  const r = await repo.claimRequest(owner, input(s))
  await repo.completeRequest(r.id, { ...result, ...overrides })
  return r
}

test('migrations are repeatable, detect changed versions, and rollback a failed migration', async t => {
  const { db } = await setup(t)
  const migrations = await readMigrations()
  await migrate(db, migrations)
  const altered = migrations.map((migration, i) => i === 0 ? { ...migration, checksum: 'changed' } : migration)
  await assert.rejects(migrate(db, altered), /modified/)
  const version = Math.max(...migrations.map(migration => migration.version)) + 1
  await assert.rejects(migrate(db, [...migrations, { version, checksum: 'bad', sql: 'CREATE TABLE should_rollback(id TEXT); INSERT INTO nonexistent VALUES(1)' }]), /no such table: nonexistent/)
  assert.equal(await one(db, "SELECT name FROM sqlite_master WHERE name='should_rollback'"), null)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM schema_migrations')).n, migrations.length)
  await migrate(db, [...migrations, { version, checksum: 'trigger', sql: `
    CREATE TABLE trigger_test(id INTEGER);
    CREATE TRIGGER test_trigger AFTER INSERT ON trigger_test WHEN NEW.id=1
    BEGIN INSERT INTO trigger_test VALUES(2); INSERT INTO trigger_test VALUES(3); END;
    INSERT INTO trigger_test VALUES(1);
  ` }])
  assert.deepEqual((await query(db, 'SELECT id FROM trigger_test ORDER BY id')).map(row => row.id), [1, 2, 3])
})

test('upgrading schema 004 preserves the primary result, surviving conflict and existing invoices', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lesson-ledger-upgrade-'))
  const db = createDatabase({ url: `file:${join(directory, 'billing.db')}` })
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
  const migrations = await readMigrations()
  await migrate(db, migrations.slice(0, 4))
  await db.execute({ sql: 'INSERT INTO students(id,owner_id,display_name,revision) VALUES(?,?,?,1)', args: ['legacy-student', owner, 'Alice Smith'] })
  await db.execute({ sql: 'INSERT INTO invoices(id,owner_id,student_id,month,charge_agorot,snapshot) VALUES(?,?,?,?,?,?)', args: ['legacy-invoice', owner, 'legacy-student', '2026-08', 30000, '{"version":1}'] })
  const secondary = { ...result, processId: 'legacy-secondary', link: 'https://pay.example/secondary' }
  await db.execute({
    sql: `INSERT INTO payment_requests(id,owner_id,student_id,request_id,payload_hash,snapshot,revision,amount_agorot,month,state,environment,merchant,process_id,process_token,url,conflict_result)
      VALUES(?,?,?,?,?,?,?,?,?,'needs_review',?,?,?,?,?,?)`,
    args: ['legacy-request', owner, 'legacy-student', 'client-request', 'hash', '[]', 1, 30000, '2026-08', options.environment, options.merchant, result.processId, result.processToken, result.link, JSON.stringify(secondary)],
  })
  await migrate(db, migrations)
  const repo = createBillingRepository(db, options)
  const [student] = (await repo.getBilling(owner, '2026-08')).students
  assert.deepEqual(student.request.processIds, [result.processId, secondary.processId])
  assert.equal(student.remainingAgorot, 30000)
  assert.equal((await one(db, 'SELECT snapshot FROM invoices')).snapshot, '{"version":1}')
})

test('upgrading schema 004 reopens a cancelled request whose conflicting process was never reviewed', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lesson-ledger-upgrade-'))
  const db = createDatabase({ url: `file:${join(directory, 'billing.db')}` })
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
  const migrations = await readMigrations()
  await migrate(db, migrations.slice(0, 4))
  await db.execute({ sql: 'INSERT INTO students(id,owner_id,display_name,revision) VALUES(?,?,?,1)', args: ['legacy-student', owner, 'Alice Smith'] })
  const secondary = { ...result, processId: 'legacy-secondary', link: 'https://pay.example/secondary' }
  await db.execute({
    sql: `INSERT INTO payment_requests(id,owner_id,student_id,request_id,payload_hash,snapshot,revision,amount_agorot,month,state,resolution,environment,merchant,process_id,process_token,url,conflict_result)
      VALUES(?,?,?,?,?,?,?,?,?,'cancelled',?,?,?,?,?,?,?)`,
    args: ['legacy-request', owner, 'legacy-student', 'client-request', 'hash', '[]', 1, 30000, '2026-08', 'Closed the link in Grow', options.environment, options.merchant, result.processId, result.processToken, result.link, JSON.stringify(secondary)],
  })
  await migrate(db, migrations)
  const rows = await query(db, 'SELECT process_id,evidence,reviewed_at FROM payment_request_results ORDER BY id')
  assert.equal(rows.find(row => row.process_id === result.processId).evidence, 'Closed the link in Grow')
  const conflict = rows.find(row => row.process_id === secondary.processId)
  assert.equal(conflict.evidence, null)
  assert.equal(conflict.reviewed_at, null)
  const repo = createBillingRepository(db, options)
  let [student] = (await repo.getBilling(owner, '2026-08')).students
  assert.match(student.hold, /Conflicting/)
  const [review] = student.reviewRequests
  assert.deepEqual(review.processIds, [secondary.processId])
  // An old tab replaying the original close doesn't review the new process.
  await repo.closeRequest(owner, { requestId: review.id, revision: student.revision, month: '2026-08', evidence: 'Closed the link in Grow', providerClosed: true, dispatchSettled: true })
  assert.equal((await repo.getBilling(owner, '2026-08')).students[0].reviewRequests.length, 1)
  await repo.closeRequest(owner, { requestId: review.id, resultId: review.results[0].id, revision: student.revision, month: '2026-08', evidence: 'Closed the second link in Grow', providerClosed: true, dispatchSettled: true })
  ;[student] = (await repo.getBilling(owner, '2026-08')).students
  assert.equal(student.reviewRequests.length, 0)
  assert.equal(student.hold, null)
  // The original close keeps its evidence, so replaying it still matches.
  assert.equal((await one(db, 'SELECT resolution FROM payment_requests')).resolution, 'Closed the link in Grow')
  await repo.closeRequest(owner, { requestId: review.id, revision: student.revision, month: '2026-08', evidence: 'Closed the link in Grow', providerClosed: true, dispatchSettled: true })
})

test('upgrading reopens a completed request whose conflicting process was never reviewed', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lesson-ledger-upgrade-'))
  const db = createDatabase({ url: `file:${join(directory, 'billing.db')}` })
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
  const migrations = await readMigrations()
  await migrate(db, migrations.slice(0, 4))
  await db.execute({ sql: 'INSERT INTO students(id,owner_id,display_name,revision) VALUES(?,?,?,1)', args: ['legacy-student', owner, 'Alice Smith'] })
  const secondary = { ...result, processId: 'legacy-secondary', link: 'https://pay.example/secondary' }
  await db.execute({
    sql: `INSERT INTO payment_requests(id,owner_id,student_id,request_id,payload_hash,snapshot,revision,amount_agorot,month,state,resolution,environment,merchant,process_id,process_token,url,conflict_result)
      VALUES(?,?,?,?,?,?,?,?,?,'completed',?,?,?,?,?,?,?)`,
    args: ['legacy-request', owner, 'legacy-student', 'client-request', 'hash', '[]', 1, 30000, '2026-08', 'Paid in Grow', options.environment, options.merchant, result.processId, result.processToken, result.link, JSON.stringify(secondary)],
  })
  await migrate(db, migrations)
  const repo = createBillingRepository(db, options)
  const [student] = (await repo.getBilling(owner, '2026-08')).students
  assert.match(student.hold, /Conflicting/)
  assert.deepEqual(student.reviewRequests.map(review => review.processIds), [[secondary.processId]])
})

test('reviewing a stray process on a paid request keeps it completed with its confirmation', async t => {
  const { repo, events, db } = await setup(t)
  let s = await save(repo)
  const request = await ready(repo, s)
  await events.receive(notification(), { authenticated: true })
  const event = await one(db, 'SELECT id FROM payment_events')
  await repo.confirmEvent(owner, { eventId: event.id, month: '2026-08', evidence: 'Verified payment in Grow dashboard' })
  // A late Make retry creates a second Grow process for the paid request.
  await repo.completeRequest(request.id, { ...result, processId: 'stray-process', link: 'https://pay.example/stray' })
  ;[s] = (await repo.getBilling(owner, '2026-08')).students
  const [review] = s.reviewRequests
  await repo.closeRequest(owner, { requestId: review.id, resultId: review.results[0].id, revision: s.revision, month: '2026-08', evidence: 'Closed the stray link in Grow', providerClosed: true, dispatchSettled: true })
  const row = await one(db, 'SELECT state,resolution FROM payment_requests WHERE id=?', [request.id])
  assert.deepEqual({ ...row }, { state: 'completed', resolution: 'Verified payment in Grow dashboard' })
})

test('an unacknowledged price review also blocks adjusting a saved charge', async t => {
  const { repo, db } = await setup(t)
  const s = await save(repo)
  await createSettingsRepository(db).importLocal(owner, { settings: { default_prices: { regular: { 60: 100.666, 45: 95, 30: 80 }, non_regular: { 60: 120, 45: 100, 30: 90 } } } })
  await assert.rejects(repo.adjustInvoice(owner, { invoiceId: s.invoices[0].id, actionId: crypto.randomUUID(), revision: s.revision, month: '2026-08', chargeAgorot: 30200, evidence: 'Rounded rate applied' }), /imported price changes/)
})

test('a reopened request with every process already reviewed can still be closed', async t => {
  const { repo, db } = await setup(t)
  let s = await save(repo)
  const request = await ready(repo, s)
  s = (await repo.getBilling(owner, '2026-08')).students[0]
  await repo.closeRequest(owner, { requestId: request.id, revision: s.revision, month: '2026-08', evidence: 'Closed the link in Grow', providerClosed: true, dispatchSettled: true })
  // A shared process reopens it without adding a result of its own.
  await db.execute({ sql: "UPDATE payment_requests SET state='needs_review' WHERE id=?", args: [request.id] })
  s = (await repo.getBilling(owner, '2026-08')).students[0]
  const closure = { requestId: request.id, revision: s.revision, month: '2026-08', evidence: 'Shared process reconciled in Grow', providerClosed: true, dispatchSettled: true }
  const closed = await repo.closeRequest(owner, closure)
  assert.deepEqual(await repo.closeRequest(owner, closure), closed)
  const history = await one(db, 'SELECT * FROM payment_request_closures WHERE request_id=?', [request.id])
  assert.equal(history.evidence, closure.evidence)
  assert.equal(history.reviewed_by, owner)
  assert.ok(history.reviewed_at)
  await assert.rejects(repo.closeRequest(owner, { ...closure, evidence: 'Different closure evidence' }), /different evidence/)
  // Replaying the recorded closure must not clear a later unexpected result.
  await repo.completeRequest(request.id, { ...result, processId: 'later-stray', link: 'https://pay.example/stray' })
  const reopened = await repo.getBilling(owner, '2026-08')
  assert.deepEqual(await repo.closeRequest(owner, closure), reopened)
  assert.ok(reopened.students[0].hold)
  assert.equal((await one(db, 'SELECT resolution FROM payment_requests WHERE id=?', [request.id])).resolution, 'Closed the link in Grow')
})

test('a price review imported in one browser blocks invoices from any browser until acknowledged', async t => {
  const { repo, db } = await setup(t)
  const settings = createSettingsRepository(db)
  const legacy = { default_prices: { regular: { 60: 100.666, 45: 95, 30: 80 }, non_regular: { 60: 120, 45: 100, 30: 90 } } }
  const imported = await settings.importLocal(owner, { settings: legacy })
  assert.deepEqual(imported.settings.doc.price_review.changes.map(change => change.to), [100.67])
  assert.equal(imported.settings.doc.price_review.changes[0].from, 100.666)
  assert.equal(imported.settings.doc.price_review.original, undefined)
  // A second browser has no local record of the review; the server still refuses.
  await assert.rejects(repo.saveMonth(owner, { month: '2026-08', entries: [{ student: 'Alice Smith', chargeAgorot: 30000, version: null }] }), /imported price changes/)
  const { settings: current } = await settings.getAll(owner)
  // Ordinary saves can't clear it, whether they omit the key or send null.
  const older = { ...current.doc }
  delete older.price_review
  let kept = await settings.saveSettings(owner, { doc: older, baseVersion: current.version })
  kept = await settings.saveSettings(owner, { doc: { ...current.doc, price_review: null }, baseVersion: kept.version })
  assert.deepEqual(kept.doc.price_review, current.doc.price_review)
  await assert.rejects(save(repo), /imported price changes/)
  await assert.rejects(settings.acknowledgePriceReview(owner, { review: { ...current.doc.price_review, changes: [] } }), /changed/)
  await settings.acknowledgePriceReview(owner, { review: current.doc.price_review })
  assert.equal((await save(repo)).currentAgorot, 30000)
})

test('partial payments carry once across months and never create a duplicated charge', async t => {
  const { repo, events, db } = await setup(t)
  let s = await save(repo)
  await repo.recordManual(owner, { ...input(s), actionId: crypto.randomUUID(), source: 'bank', amountAgorot: 10000, evidence: 'Bank receipt 12345' })
  s = await save(repo, '2026-09', 40000)
  assert.equal(s.priorAgorot, 20000)
  assert.equal(s.remainingAgorot, 60000)
  const r = await repo.claimRequest(owner, input(s, { month: '2026-09' }))
  assert.equal(r.amount_agorot, 60000)
  await repo.completeRequest(r.id, { ...result, amountAgorot: 60000 })
  await events.receive(notification({ sum: '600' }), { authenticated: true })
  const report = await one(db, 'SELECT id FROM payment_events')
  await repo.confirmEvent(owner, { eventId: report.id, month: '2026-09', evidence: 'Checked Grow transaction and amount' })
  s = (await repo.getBilling(owner, '2026-09')).students[0]
  assert.equal(s.remainingAgorot, 0)
  assert.equal(s.priorAgorot, 0)
  assert.equal(s.invoices.length, 2)
  assert.equal(s.invoices.reduce((n, invoice) => n + invoice.chargeAgorot, 0), 70000)
  assert.equal((await repo.getBilling(owner, '2026-09')).students[0].remainingAgorot, 0)
})

test('identical concurrent requests dispatch once; cross-month requests cannot overlap', async t => {
  const { repo, db } = await setup(t)
  const s = await save(repo)
  const payload = input(s)
  const attempts = await Promise.allSettled([repo.claimRequest(owner, payload), repo.claimRequest(owner, payload)])
  assert.equal(attempts.filter(r => r.status === 'fulfilled' && r.value.dispatch).length, 1)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_requests')).n, 1)
  const existing = attempts.find(r => r.status === 'fulfilled' && r.value.dispatch).value
  await repo.completeRequest(existing.id, result)
  const september = await save(repo, '2026-09', 40000)
  await assert.rejects(repo.claimRequest(owner, input(september, { month: '2026-09' })), /existing payment link/)
})

test('a lost creation response is held; retries cannot call Make again; late results recover it', async t => {
  const { repo, db } = await setup(t)
  const s = await save(repo)
  const payload = input(s)
  let calls = 0
  const provider = { webhookUrl: 'https://make.example/create', apiKey: 'test-key', fetchImpl: async () => { calls++; throw new Error('timeout') } }
  await assert.rejects(prepareDurableLink(repo, owner, payload, provider), /uncertain/)
  const retry = await prepareDurableLink(repo, owner, payload, provider)
  assert.equal(retry.state, 'unknown')
  assert.equal(calls, 1)
  const r = await one(db, 'SELECT * FROM payment_requests')
  await repo.completeRequest(r.id, result)
  const recovered = await prepareDurableLink(repo, owner, payload, provider)
  assert.equal(recovered.link, result.link)
  assert.equal(calls, 1)
  await assert.rejects(repo.claimRequest(owner, { ...payload, phone: '0507654321' }), /different payment details/)
})

test('callbacks before link results are quarantined, then matched; no payment is posted automatically', async t => {
  const { repo, events, db } = await setup(t)
  const s = await save(repo)
  const r = await repo.claimRequest(owner, input(s))
  await events.receive(notification(), { authenticated: true })
  assert.equal((await one(db, 'SELECT state FROM payment_events')).state, 'quarantined')
  await repo.completeRequest(r.id, result)
  await events.runJobs()
  const billing = await repo.getBilling(owner, '2026-08')
  assert.equal(billing.students[0].pending.length, 1)
  assert.ok(billing.students[0].hold)
  assert.equal(billing.students[0].remainingAgorot, 30000)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 0)
  assert.equal((await one(db, 'SELECT state FROM integration_jobs')).state, 'needs_review')
})

test('multiple receipts and manual confirmation of one transaction post principal once', async t => {
  const { repo, events, db } = await setup(t)
  const s = await save(repo)
  await ready(repo, s)
  await events.receive(notification(), { authenticated: true })
  await events.receive(notification(), { authenticated: true })
  await events.receive(notification({ paymentDate: '01/08/26' }), { authenticated: true })
  const reports = await query(db, 'SELECT id FROM payment_events')
  assert.equal(reports.length, 2)
  for (const report of reports) await repo.confirmEvent(owner, { eventId: report.id, month: '2026-08', evidence: 'Checked transaction in Grow dashboard' })
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 1)
  assert.equal((await one(db, 'SELECT SUM(agorot) AS n FROM payment_allocations')).n, 30000)
  assert.equal((await one(db, "SELECT COUNT(*) AS n FROM integration_jobs WHERE operation='approve'")).n, 1)
  const paid = (await repo.getBilling(owner, '2026-08')).students[0]
  assert.equal(paid.remainingAgorot, 0)
  assert.equal(paid.hold, null)
})

test('principal, allocations and acknowledgement jobs roll back together on failure', async t => {
  const { repo, events, db } = await setup(t)
  const s = await save(repo)
  await ready(repo, s)
  await events.receive(notification(), { authenticated: true })
  const report = await one(db, 'SELECT id FROM payment_events')
  // Inject a real constraint failure at the final acknowledgement insert.
  await db.execute("CREATE TRIGGER fail_approval BEFORE INSERT ON integration_jobs WHEN NEW.operation='approve' BEGIN SELECT RAISE(ABORT, 'injected failure'); END")
  await assert.rejects(repo.confirmEvent(owner, { eventId: report.id, month: '2026-08', evidence: 'Dashboard verified transaction' }), /injected failure/)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 0)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_allocations')).n, 0)
  assert.equal((await one(db, 'SELECT state FROM payment_events')).state, 'reported')
  assert.equal((await one(db, "SELECT COUNT(*) AS n FROM integration_jobs WHERE operation='approve'")).n, 0)
  assert.equal((await one(db, 'SELECT purge_after FROM integration_payloads')).purge_after, null)
  await db.execute('DROP TRIGGER fail_approval')
  await repo.confirmEvent(owner, { eventId: report.id, month: '2026-08', evidence: 'Dashboard verified transaction' })
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_allocations')).n, 1)
})

test('intake rolls back receipt and encrypted payload when job insertion fails', async t => {
  const { events, db } = await setup(t)
  await db.execute("CREATE TRIGGER fail_job BEFORE INSERT ON integration_jobs BEGIN SELECT RAISE(ABORT, 'injected failure'); END")
  await assert.rejects(events.receive(notification()), /injected failure/)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_events')).n, 0)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM integration_payloads')).n, 0)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM integration_jobs')).n, 0)
  await db.execute('DROP TRIGGER fail_job')
  await events.receive(notification())
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM integration_jobs')).n, 1)
})

test('reversals consume excess first, then reopen original invoices, and are idempotent', async t => {
  const { repo, db } = await setup(t)
  let s = await save(repo)
  const paid = await repo.recordManual(owner, { ...input(s), source: 'cash', actionId: crypto.randomUUID(), amountAgorot: 40000, evidence: 'Cash received and counted' })
  s = paid.students[0]
  assert.ok(s.hold)
  assert.equal(s.payments[0].creditAgorot, 10000)
  const reverse = { paymentId: s.payments[0].id, month: '2026-08', revision: s.revision, actionId: crypto.randomUUID(), amountAgorot: 15000, evidence: 'Refund returned to student' }
  await repo.reversePayment(owner, reverse)
  await repo.reversePayment(owner, reverse)
  s = (await repo.getBilling(owner, '2026-08')).students[0]
  assert.equal(s.remainingAgorot, 5000)
  assert.equal(s.payments[0].creditAgorot, 0)
  assert.equal((await one(db, 'SELECT SUM(agorot) AS n FROM payment_allocations')).n, 25000)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_reversals')).n, 1)
})

test('cash settlement does not release an already delivered Grow link', async t => {
  const { repo } = await setup(t)
  let s = await save(repo)
  const r = await ready(repo, s)
  s = (await repo.recordManual(owner, { ...input(s), actionId: crypto.randomUUID(), source: 'bank', amountAgorot: 30000, evidence: 'Bank transfer reference ABC' })).students[0]
  assert.equal(s.request.reusable, false)
  assert.equal(s.request.id, r.id)
  s = await save(repo, '2026-09', 40000)
  await assert.rejects(repo.claimRequest(owner, input(s, { month: '2026-09' })), /existing payment link/)
})

test('owner isolation, aliases and recovery gates apply even to known identifiers', async t => {
  const { repo, db } = await setup(t)
  const s = await save(repo)
  await assert.rejects(repo.recordManual('other@example.com', { ...input(s), source: 'cash', actionId: crypto.randomUUID(), amountAgorot: 100, evidence: 'Cash receipt checked' }), /not found/)
  await repo.addAlias(owner, { studentId: s.id, alias: 'Alice Renamed', month: '2026-08' })
  const renamed = await save(repo, '2026-09', 40000, 'Alice Renamed')
  assert.equal(renamed, undefined) // display name is stable; alias does not create a second student.
  assert.equal((await repo.getBilling(owner, '2026-09')).students.length, 1)
  await db.execute("UPDATE billing_control SET mode='recovery'")
  await assert.rejects(repo.claimRequest(owner, input(s)), /recovery/)
  assert.equal((await repo.getBilling('other@example.com', '2026-08')).students.length, 0)
})

test('a linked name can be unlinked, but a student keeps at least one name', async t => {
  const { repo } = await setup(t)
  const s = await save(repo)
  await repo.addAlias(owner, { studentId: s.id, alias: 'Alice Renamed', month: '2026-08' })
  const after = (await repo.removeAlias(owner, { studentId: s.id, alias: 'Alice Renamed', month: '2026-08' })).students[0]
  assert.deepEqual(after.aliases, s.aliases)
  await assert.rejects(repo.removeAlias(owner, { studentId: s.id, alias: 'Alice Renamed', month: '2026-08' }), /not linked/)
  await assert.rejects(repo.removeAlias(owner, { studentId: s.id, alias: s.aliases[0], month: '2026-08' }), /at least one/)
})

test('reducing a paid invoice creates held credit; changed adjustment retries are rejected', async t => {
  const { repo } = await setup(t)
  let s = await save(repo)
  s = (await repo.recordManual(owner, { ...input(s), source: 'bank', actionId: crypto.randomUUID(), amountAgorot: 30000, evidence: 'Bank transaction checked' })).students[0]
  const adjustment = { invoiceId: s.invoices[0].id, actionId: crypto.randomUUID(), revision: s.revision, month: '2026-08', chargeAgorot: 20000, evidence: 'Lesson cancelled and charge corrected' }
  await repo.adjustInvoice(owner, adjustment)
  await assert.rejects(repo.adjustInvoice(owner, { ...adjustment, chargeAgorot: 10000 }), /reused/)
  s = (await repo.getBilling(owner, '2026-08')).students[0]
  assert.equal(s.remainingAgorot, 0)
  assert.equal(s.payments[0].creditAgorot, 10000)
  assert.ok(s.hold)
})

test('legacy links import idempotently without establishing debt and block collection until reviewed', async t => {
  const { repo, db } = await setup(t)
  const entry = { student: 'Alice Smith', month: '2026-07', link: 'https://pay.example/old', amountAgorot: 50000 }
  await repo.importLegacy(owner, { month: '2026-08', entries: [entry] })
  await repo.importLegacy(owner, { month: '2026-08', entries: [entry] })
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM invoices')).n, 0)
  let s = await save(repo)
  assert.equal(s.remainingAgorot, 30000)
  assert.equal(s.legacy.length, 1)
  await assert.rejects(repo.claimRequest(owner, input(s)), /Historical/)
  await repo.resolveLegacy(owner, { month: '2026-08', legacyId: s.legacy[0].id, providerClosed: true, evidence: 'Old link checked and closed in Grow' })
  s = (await repo.getBilling(owner, '2026-08')).students[0]
  assert.equal(s.hold, null)
  assert.equal(s.remainingAgorot, 30000)
  await repo.importLegacy(owner, { month: '2026-08', entries: [entry] })
  assert.equal((await repo.getBilling(owner, '2026-08')).students[0].hold, null)
})

test('a legacy import skips entries it can never store and imports the rest', async t => {
  const { repo } = await setup(t)
  const good = { student: 'Alice Smith', month: '2026-07', link: 'https://pay.example/old', amountAgorot: 50000 }
  const result = await repo.importLegacy(owner, { month: '2026-08', entries: [
    { ...good, student: '   ' }, good, { ...good, link: 'http://pay.example/old' }, { ...good, amountAgorot: null }, { ...good, student: 'x'.repeat(161) }, null,
  ] })
  assert.equal(result.imported, 1)
  assert.deepEqual(result.skipped, [0, 2, 3, 4, 5])
  assert.deepEqual(result.entryIds.map(id => id === null), [true, false, true, true, true, true])
  assert.equal((await repo.getBilling(owner, '2026-08')).students[0].legacy.length, 1)
})

test('approval replays encrypted payload, purges only after success, and retains ledger evidence', async t => {
  let clock = Date.now()
  const calls = []
  const { repo, events, db } = await setup(t, {
    now: () => clock,
    operationsUrl: 'https://make.example/operations', apiKey: 'test-api-key',
    fetchImpl: async (_url, request) => {
      const body = JSON.parse(request.body)
      calls.push(body)
      return { ok: true, json: async () => ({ version: 1, action: 'approve', jobId: body.jobId, approved: true }) }
    },
  })
  const s = await save(repo)
  await ready(repo, s)
  await events.receive(notification(), { authenticated: true })
  await events.receive(notification({ paymentDate: '01/08/26' }), { authenticated: true })
  const payload = await one(db, 'SELECT * FROM integration_payloads')
  assert.equal(payload.ciphertext.includes('txn-secret'), false)
  const event = await one(db, 'SELECT id FROM payment_events')
  await repo.confirmEvent(owner, { eventId: event.id, month: '2026-08', evidence: 'Verified payment in Grow dashboard' })
  await events.runJobs()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].data.transactionToken, 'txn-secret')
  assert.equal((await one(db, "SELECT state FROM integration_jobs WHERE operation='approve'")).state, 'done')
  assert.ok((await one(db, 'SELECT ciphertext FROM integration_payloads')).ciphertext)
  await events.receive(notification({ paymentDate: '1/08/2026' }), { authenticated: true })
  const duplicate = await one(db, "SELECT id FROM payment_events WHERE state='reported'")
  await repo.confirmEvent(owner, { eventId: duplicate.id, month: '2026-08', evidence: 'Verified duplicate transaction in Grow dashboard' })
  clock += 86_400_001
  await events.runJobs()
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM integration_payloads WHERE ciphertext IS NOT NULL')).n, 0)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 1)
})

function growLink(transactions) {
  return { paymentLinkProcessId: result.processId, paymentLinkProcessToken: result.processToken, paymentLinkType: '2',
    paymentLinkTransactions: [{ processId: '38702571', transactions }] }
}
function growPayment(overrides = {}) {
  return { status: 'שולם', statusCode: '2', paymentType: '2', sum: '300', allPaymentsNum: '1', paymentDate: '01/08/26',
    transactionId: 'transaction123', transactionToken: 'txn-secret', paymentLinkProcessId: result.processId, ...overrides }
}
function lookupProvider(calls, link, { approve = true } = {}) {
  return {
    autoConfirm: true, operationsUrl: 'https://make.example/operations',
    fetchImpl: async (_url, request) => {
      const body = JSON.parse(request.body)
      calls.push(body)
      if (body.action === 'lookup') return { ok: true, json: async () => ({ version: 1, action: 'lookup', jobId: body.jobId, link: typeof link === 'function' ? link(body) : link }) }
      return { ok: true, json: async () => ({ version: 1, action: 'approve', jobId: body.jobId, approved: approve }) }
    },
  }
}

test('a payment Grow shows paid on the request\'s own link is confirmed and approved automatically', async t => {
  const calls = []
  const { repo, events, db } = await setup(t, lookupProvider(calls, growLink([growPayment()])))
  const s = await save(repo)
  await ready(repo, s)
  // A forged token in the report is never used for the lookup.
  await events.receive(notification({ paymentLinkProcessToken: 'forged-token' }), { authenticated: true })
  await events.runJobs()
  assert.deepEqual(calls[0].data, { paymentLinkProcessId: result.processId, paymentLinkProcessToken: result.processToken })
  const payment = await one(db, 'SELECT * FROM payments')
  assert.equal(payment.amount_agorot, 30000)
  assert.match(payment.evidence, /Verified automatically in Grow.*transaction123/)
  assert.equal((await one(db, 'SELECT state FROM payment_events')).state, 'confirmed')
  assert.equal((await one(db, "SELECT state FROM integration_jobs WHERE operation='verify'")).state, 'done')
  assert.equal((await one(db, "SELECT state FROM integration_jobs WHERE operation='approve'")).state, 'done')
  assert.deepEqual(calls.map(call => call.action), ['lookup', 'approve'])
  const paid = (await repo.getBilling(owner, '2026-08')).students[0]
  assert.equal(paid.remainingAgorot, 0)
  assert.equal(paid.hold, null)
})

test('reports Grow does not show as fully paid on the link stay for the teacher', async t => {
  const cases = [
    ['no transaction yet', []],
    ['another transaction', [growPayment({ transactionId: 'other' })]],
    ['not paid', [growPayment({ statusCode: '3' })]],
    ['a different sum', [growPayment({ sum: '200' })]],
    ['installments', [growPayment({ allPaymentsNum: '3' })]],
  ]
  for (const [name, transactions] of cases) {
    const calls = []
    const { repo, events, db } = await setup(t, lookupProvider(calls, growLink(transactions)))
    const s = await save(repo)
    await ready(repo, s)
    await events.receive(notification(), { authenticated: true })
    await events.runJobs()
    assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 0, name)
    const job = await one(db, "SELECT state,error FROM integration_jobs WHERE operation='verify'")
    assert.equal(job.state, 'needs_review', name)
    assert.match(job.error, /Grow does not show this payment/, name)
    assert.equal((await repo.getBilling(owner, '2026-08')).students[0].pending.length, 1, name)
  }
})

test('a report for a different amount than requested is not looked up or confirmed', async t => {
  const calls = []
  const { repo, events, db } = await setup(t, lookupProvider(calls, growLink([growPayment({ sum: '200' })])))
  const s = await save(repo)
  await ready(repo, s)
  await events.receive(notification({ sum: '200' }), { authenticated: true })
  await events.runJobs()
  assert.equal(calls.length, 0)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 0)
  assert.equal((await one(db, "SELECT state FROM integration_jobs WHERE operation='verify'")).state, 'needs_review')
})

test('a failed Grow lookup is retried, then left for the teacher; without the flag nothing is looked up', async t => {
  let clock = Date.now()
  let calls = 0
  const { repo, events, db } = await setup(t, { now: () => clock, autoConfirm: true, operationsUrl: 'https://make.example/operations', fetchImpl: async () => { calls++; throw new Error('timeout') } })
  const s = await save(repo)
  await ready(repo, s)
  await events.receive(notification(), { authenticated: true })
  for (let run = 0; run < 3; run++) {
    await events.runJobs()
    clock += 60 * 60_000
  }
  assert.equal(calls, 3)
  const job = await one(db, "SELECT state,error FROM integration_jobs WHERE operation='verify'")
  assert.equal(job.state, 'needs_review')
  assert.match(job.error, /Grow lookup failed/)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 0)

  const lookups = []
  const off = await setup(t, { ...lookupProvider(lookups, growLink([growPayment()])), autoConfirm: false })
  await ready(off.repo, await save(off.repo))
  await off.events.receive(notification(), { authenticated: true })
  await off.events.runJobs()
  assert.equal(lookups.length, 0)
  assert.equal((await one(off.db, "SELECT state FROM integration_jobs WHERE operation='verify'")).state, 'needs_review')
})

test('the daily sweep finds a paid link whose notification never arrived, confirms it and approves it', async t => {
  const calls = []
  const { repo, events, db } = await setup(t, lookupProvider(calls, growLink([growPayment({ transactionToken: 'txn-secret' })])))
  const s = await save(repo)
  await ready(repo, s)
  assert.deepEqual(await events.sweepOpenLinks(), { checked: 1, confirmed: 1 })
  assert.deepEqual(calls[0].data, { paymentLinkProcessId: result.processId, paymentLinkProcessToken: result.processToken })
  const payment = await one(db, 'SELECT * FROM payments')
  assert.equal(payment.amount_agorot, 30000)
  assert.match(payment.evidence, /daily payment link check/)
  await events.runJobs()
  assert.equal((await one(db, "SELECT state FROM integration_jobs WHERE operation='approve'")).state, 'done')
  assert.equal(calls.at(-1).data.transactionToken, 'txn-secret')
  // The late notification for the same transaction is a duplicate.
  await events.receive(notification({ transactionToken: 'txn-secret', paymentDate: '01/08/26' }), { authenticated: true })
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_events')).n, 1)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 1)
  // A completed request is no longer swept.
  assert.deepEqual(await events.sweepOpenLinks(), { checked: 0, confirmed: 0 })
})

test('the sweep confirms a report left for review before automatic checks were enabled', async t => {
  const { repo, events, db } = await setup(t)
  const s = await save(repo)
  await ready(repo, s)
  await events.receive(notification(), { authenticated: true })
  await events.runJobs()
  assert.equal((await one(db, "SELECT state FROM integration_jobs WHERE operation='verify'")).state, 'needs_review')
  const calls = []
  const checking = createPaymentEvents(db, { ...options, postEvent: repo.postEvent, ...lookupProvider(calls, growLink([growPayment()])) })
  assert.deepEqual(await checking.sweepOpenLinks(), { checked: 1, confirmed: 1 })
  assert.equal((await one(db, 'SELECT state FROM payment_events')).state, 'confirmed')
  assert.equal((await one(db, "SELECT state FROM integration_jobs WHERE operation='verify'")).state, 'done')
  assert.equal((await repo.getBilling(owner, '2026-08')).students[0].remainingAgorot, 0)
})

test('the sweep reports a partial payment for the teacher without posting it', async t => {
  const calls = []
  const { repo, events, db } = await setup(t, lookupProvider(calls, growLink([growPayment({ sum: '200' })])))
  const s = await save(repo)
  await ready(repo, s)
  assert.deepEqual(await events.sweepOpenLinks(), { checked: 1, confirmed: 0 })
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 0)
  const student = (await repo.getBilling(owner, '2026-08')).students[0]
  assert.equal(student.pending.length, 1)
  assert.ok(student.hold)
})

test('the sweep checks the least recently checked links first and stops when Grow is unreachable', async t => {
  const calls = []
  let failing = false
  const provider = lookupProvider(calls, body => ({ ...growLink([]), paymentLinkProcessId: body.data.paymentLinkProcessId }))
  const lookup = provider.fetchImpl
  provider.fetchImpl = async (url, request) => { if (failing) throw new Error('timeout'); return lookup(url, request) }
  const { repo, events } = await setup(t, provider)
  await ready(repo, await save(repo))
  await ready(repo, await save(repo, '2026-08', 30000, 'Bob Jones'), { processId: 'process456', processToken: 'token456', link: 'https://pay.example/bob' })
  assert.deepEqual(await events.sweepOpenLinks({ limit: 1 }), { checked: 1, confirmed: 0 })
  assert.deepEqual(await events.sweepOpenLinks({ limit: 1 }), { checked: 1, confirmed: 0 })
  assert.deepEqual(calls.map(call => call.data.paymentLinkProcessId).sort(), ['process123', 'process456'])
  failing = true
  assert.deepEqual(await events.sweepOpenLinks(), { checked: 0, confirmed: 0 })
})

test('the sweep never posts a transaction the teacher dismissed, however Grow formats it now', async t => {
  const calls = []
  const { repo, events, db } = await setup(t, lookupProvider(calls, growLink([growPayment({ transactionToken: 'txn-secret', paymentDate: '01/08/2026' })])))
  const s = await save(repo)
  await ready(repo, s)
  await events.receive(notification(), { authenticated: true })
  const report = await one(db, 'SELECT id FROM payment_events')
  await repo.resolveEvent(owner, { eventId: report.id, month: '2026-08', evidence: 'Refunded in the Grow dashboard' })
  assert.deepEqual(await events.sweepOpenLinks(), { checked: 1, confirmed: 0 })
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 0)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_events')).n, 1)
})

test('a late, differently formatted notification for a confirmed payment is settled without a hold', async t => {
  const calls = []
  const { repo, events, db } = await setup(t, lookupProvider(calls, growLink([growPayment({ transactionToken: 'txn-secret' })])))
  const s = await save(repo)
  await ready(repo, s)
  assert.deepEqual(await events.sweepOpenLinks(), { checked: 1, confirmed: 1 })
  await events.receive(notification({ transactionToken: 'txn-secret', paymentDate: '1/8/2026' }), { authenticated: true })
  // Settled at intake, before any job runs.
  assert.equal((await one(db, "SELECT COUNT(*) AS n FROM payment_events WHERE state='confirmed'")).n, 2)
  assert.equal((await repo.getBilling(owner, '2026-08')).students[0].hold, null)
  await events.runJobs()
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 1)
  const student = (await repo.getBilling(owner, '2026-08')).students[0]
  assert.equal(student.hold, null)
  assert.equal(student.pending.length, 0)
})

test('a request that changes during the Grow lookup is not confirmed automatically', async t => {
  let db
  const calls = []
  const provider = lookupProvider(calls, growLink([growPayment()]))
  const lookup = provider.fetchImpl
  provider.fetchImpl = async (url, request) => {
    if (JSON.parse(request.body).action === 'lookup') await db.execute("UPDATE payment_requests SET state='needs_review',review_reason='Unexpected Grow link result.'")
    return lookup(url, request)
  }
  const setupResult = await setup(t, provider)
  db = setupResult.db
  const { repo, events } = setupResult
  await ready(repo, await save(repo))
  await events.receive(notification(), { authenticated: true })
  await events.runJobs()
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 0)
  const job = await one(db, "SELECT state,error FROM integration_jobs WHERE operation='verify'")
  assert.equal(job.state, 'needs_review')
  assert.match(job.error, /changed before automatic confirmation/)
})

test('one link whose lookup keeps failing does not stop the sweep checking the others', async t => {
  const calls = []
  const provider = lookupProvider(calls, body => ({ ...growLink([]), paymentLinkProcessId: body.data.paymentLinkProcessId }))
  const lookup = provider.fetchImpl
  provider.fetchImpl = async (url, request) => {
    if (JSON.parse(request.body).data.paymentLinkProcessId === 'process123') return { ok: true, json: async () => { throw new SyntaxError('Accepted') } }
    return lookup(url, request)
  }
  const { repo, events } = await setup(t, provider)
  await ready(repo, await save(repo))
  await ready(repo, await save(repo, '2026-08', 30000, 'Bob Jones'), { processId: 'process456', processToken: 'token456', link: 'https://pay.example/bob' })
  assert.deepEqual(await events.sweepOpenLinks({ limit: 1 }), { checked: 0, confirmed: 0 })
  assert.deepEqual(await events.sweepOpenLinks({ limit: 1 }), { checked: 1, confirmed: 0 })
  assert.deepEqual(await events.sweepOpenLinks(), { checked: 1, confirmed: 0 })
  assert.ok(calls.some(call => call.data.paymentLinkProcessId === 'process456'))
})

test('the sweep leaves transactions without an approval token or in another currency to the teacher', async t => {
  for (const transaction of [growPayment({ transactionToken: undefined }), growPayment({ currency: 'USD' })]) {
    const { repo, events, db } = await setup(t, lookupProvider([], growLink([transaction])))
    await ready(repo, await save(repo))
    assert.deepEqual(await events.sweepOpenLinks(), { checked: 1, confirmed: 0 })
    assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 0)
  }
})

test('confirming a report whose replay payload expired refreshes it from Grow so approval can run', async t => {
  let clock = Date.now()
  const calls = []
  const { repo, events, db } = await setup(t, { ...lookupProvider(calls, growLink([growPayment({ transactionToken: 'grow-token' })])), now: () => clock })
  await ready(repo, await save(repo))
  await events.receive(notification(), { authenticated: true })
  clock += 8 * 86_400_000
  assert.deepEqual(await events.sweepOpenLinks(), { checked: 1, confirmed: 1 })
  await events.runJobs()
  assert.equal((await one(db, "SELECT state FROM integration_jobs WHERE operation='approve'")).state, 'done')
  assert.equal(calls.at(-1).data.transactionToken, 'grow-token')
})

test('a reformatted notification of a dismissed transaction is never confirmed automatically', async t => {
  const calls = []
  const { repo, events, db } = await setup(t, lookupProvider(calls, growLink([growPayment()])))
  await ready(repo, await save(repo))
  await events.receive(notification(), { authenticated: true })
  const report = await one(db, 'SELECT id FROM payment_events')
  await repo.resolveEvent(owner, { eventId: report.id, month: '2026-08', evidence: 'Refunded in the Grow dashboard' })
  await events.receive(notification({ paymentDate: '1/8/2026' }), { authenticated: true })
  await events.runJobs()
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 0)
  assert.match((await one(db, "SELECT error FROM integration_jobs WHERE operation='verify' AND state='needs_review'")).error, /dismissed this transaction/)
})

test('automatic confirmation approves with Grow\'s own transaction fields, even after the report\'s payload expired', async t => {
  let clock = Date.now()
  const calls = []
  const { repo, events, db } = await setup(t, { ...lookupProvider(calls, growLink([growPayment({ transactionToken: 'grow-token' })])), now: () => clock })
  await ready(repo, await save(repo))
  // The notification carried no token, and its payload expires before the check runs.
  await db.execute("UPDATE integration_jobs SET state='done'")
  await events.receive(notification({ transactionToken: undefined }), { authenticated: true })
  clock += 8 * 86_400_000
  await db.execute("UPDATE integration_jobs SET state='pending',next_attempt=0 WHERE operation='verify'")
  await events.runJobs()
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 1)
  assert.equal((await one(db, "SELECT state FROM integration_jobs WHERE operation='approve'")).state, 'done')
  assert.equal(calls.at(-1).action, 'approve')
  assert.equal(calls.at(-1).data.transactionToken, 'grow-token')
})

test('an earlier report with the wrong amount does not hide the full payment Grow shows', async t => {
  const { repo, events, db } = await setup(t, lookupProvider([], growLink([growPayment()])))
  await ready(repo, await save(repo))
  await events.receive(notification({ sum: '200' }), { authenticated: true })
  assert.deepEqual(await events.sweepOpenLinks(), { checked: 1, confirmed: 1 })
  assert.equal((await one(db, 'SELECT amount_agorot FROM payments')).amount_agorot, 30000)
})

test('partial payments listed first on a link do not crowd out the full payment', async t => {
  const partials = Array.from({ length: 11 }, (_, i) => growPayment({ transactionId: `partial${i}`, sum: '10' }))
  const { repo, events, db } = await setup(t, lookupProvider([], growLink([...partials, growPayment()])))
  await ready(repo, await save(repo))
  assert.deepEqual(await events.sweepOpenLinks(), { checked: 1, confirmed: 1 })
  assert.equal((await one(db, 'SELECT amount_agorot FROM payments')).amount_agorot, 30000)
})

test('a dismissal made while the receipt was unmatched still stops automatic confirmation', async t => {
  const { repo, events, db } = await setup(t, lookupProvider([], growLink([growPayment()])))
  const s = await save(repo)
  const r = await repo.claimRequest(owner, input(s))
  await events.receive(notification(), { authenticated: true })
  const receipt = await one(db, 'SELECT id,state FROM payment_events')
  assert.equal(receipt.state, 'quarantined')
  await repo.resolveEvent(owner, { eventId: receipt.id, month: '2026-08', evidence: 'Refunded in the Grow dashboard' })
  await repo.completeRequest(r.id, result)
  await events.receive(notification({ paymentDate: '1/8/2026' }), { authenticated: true })
  await events.runJobs()
  assert.deepEqual(await events.sweepOpenLinks(), { checked: 1, confirmed: 0 })
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 0)
})

test('failed attempts on a link do not hide its successful payment from the sweep', async t => {
  const failed = Array.from({ length: 10 }, (_, i) => growPayment({ transactionId: `failed${i}`, statusCode: '3' }))
  const { repo, events, db } = await setup(t, lookupProvider([], growLink([...failed, growPayment()])))
  await ready(repo, await save(repo))
  assert.deepEqual(await events.sweepOpenLinks(), { checked: 1, confirmed: 1 })
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 1)
})

test('an anonymous receipt forwarded again after its payment was confirmed is settled without a hold', async t => {
  const { repo, events, db } = await setup(t, lookupProvider([], growLink([growPayment({ paymentDate: '01/08/26' })])))
  await ready(repo, await save(repo))
  await events.receive(notification(), { authenticated: false })
  await events.runJobs()
  assert.deepEqual(await events.sweepOpenLinks(), { checked: 1, confirmed: 1 })
  await events.receive(notification(), { authenticated: true })
  assert.equal((await one(db, "SELECT COUNT(*) AS n FROM payment_events WHERE state!='confirmed'")).n, 0)
  const student = (await repo.getBilling(owner, '2026-08')).students[0]
  assert.equal(student.hold, null)
  assert.equal(student.pending.length, 0)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 1)
})

test('uncertain approvals are not blindly retried; expired payloads remain review items', async t => {
  let clock = Date.now()
  let calls = 0
  const { repo, events, db } = await setup(t, { now: () => clock, operationsUrl: 'https://make.example/operations', fetchImpl: async () => { calls++; throw new Error('timeout') } })
  const s = await save(repo)
  await ready(repo, s)
  await events.receive(notification(), { authenticated: true })
  const event = await one(db, 'SELECT id FROM payment_events')
  await repo.confirmEvent(owner, { eventId: event.id, month: '2026-08', evidence: 'Checked dashboard receipt' })
  await events.runJobs()
  await events.runJobs()
  assert.equal(calls, 1)
  assert.equal((await one(db, "SELECT state FROM integration_jobs WHERE operation='approve'")).state, 'needs_review')
  clock += 8 * 86_400_000
  await events.runJobs()
  assert.ok((await one(db, 'SELECT ciphertext FROM integration_payloads')).ciphertext)
})

test('a stale worker cannot overwrite a newer review decision', async t => {
  let signalStarted
  const started = new Promise(resolve => { signalStarted = resolve })
  let finishRequest
  const { repo, events, db } = await setup(t, { operationsUrl: 'https://make.example/operations', fetchImpl: async (_url, request) => {
    const body = JSON.parse(request.body)
    signalStarted()
    await new Promise(resolve => { finishRequest = resolve })
    return { ok: true, json: async () => ({ version: 1, action: 'approve', jobId: body.jobId, approved: true }) }
  } })
  await ready(repo, await save(repo))
  await events.receive(notification(), { authenticated: true })
  const event = await one(db, 'SELECT id FROM payment_events')
  await repo.confirmEvent(owner, { eventId: event.id, month: '2026-08', evidence: 'Verified Grow transaction' })
  const running = events.runJobs()
  await started
  await db.execute("UPDATE integration_jobs SET generation=generation+1,state='needs_review' WHERE operation='approve'")
  finishRequest()
  await running
  assert.equal((await one(db, "SELECT state FROM integration_jobs WHERE operation='approve'")).state, 'needs_review')
  assert.equal((await one(db, 'SELECT purge_after FROM integration_payloads')).purge_after, null)
})

test('restoring an older snapshot blocks creation even though its request deduplication keys are gone', async t => {
  const { repo, db, directory } = await setup(t)
  const s = await save(repo)
  const backup = join(directory, 'backup.db')
  await db.execute({ sql: 'VACUUM INTO ?', args: [backup] })
  const payload = input(s)
  await ready(repo, s)
  const restored = createDatabase({ url: `file:${backup}` })
  try {
    assert.equal((await one(restored, 'SELECT COUNT(*) AS n FROM payment_requests')).n, 0)
    const recovery = createBillingRepository(restored, { ...options, mode: 'recovery' })
    await assert.rejects(recovery.claimRequest(owner, payload), /recovery/)
    assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_requests')).n, 1)
  } finally { restored.close() }
})

test('invalid months cannot commit payments and foreign keys reject cross-owner allocations', async t => {
  const { repo, events, db } = await setup(t)
  const s = await save(repo)
  await ready(repo, s)
  await events.receive(notification(), { authenticated: true })
  const event = await one(db, 'SELECT id FROM payment_events')
  await assert.rejects(repo.confirmEvent(owner, { eventId: event.id, month: 'bad', evidence: 'Verified in Grow dashboard' }), /month/)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 0)
  await repo.confirmEvent(owner, { eventId: event.id, month: '2026-08', evidence: 'Verified in Grow dashboard' })
  const payment = await one(db, 'SELECT id FROM payments WHERE owner_id=?', [owner])
  const other = await repo.saveMonth('other@example.com', { month: '2026-08', entries: [{ student: 'Bob Jones', version: null, chargeAgorot: 100 }] })
  const sql = 'INSERT INTO payment_allocations(id,owner_id,student_id,payment_id,invoice_id,agorot) VALUES(?,?,?,?,?,?)'
  await assert.rejects(db.execute({ sql, args: [crypto.randomUUID(), owner, s.id, payment.id, other.students[0].invoices[0].id, 1] }), /FOREIGN KEY/)
  await db.execute({ sql, args: [crypto.randomUUID(), owner, s.id, payment.id, s.invoices[0].id, 1] })
})

test('a late provider result after a reviewed cancellation holds collection, even if another request exists', async t => {
  const { repo } = await setup(t)
  let s = await save(repo)
  const old = await repo.claimRequest(owner, input(s))
  await repo.unknownRequest(old.id)
  await assert.rejects(repo.closeRequest(owner, { requestId: old.id, revision: s.revision, month: '2026-08', providerClosed: true, evidence: 'Looked at the Grow dashboard' }), /Make execution/)
  await repo.closeRequest(owner, { requestId: old.id, revision: s.revision, month: '2026-08', providerClosed: true, dispatchSettled: true, evidence: 'Make execution ended; Grow closure and final payment state checked' })
  s = (await repo.getBilling(owner, '2026-08')).students[0]
  const newer = await repo.claimRequest(owner, input(s))
  await repo.completeRequest(newer.id, { ...result, processId: 'newer-process' })
  const late = await repo.completeRequest(old.id, result)
  assert.equal(late.state, 'needs_review')
  s = (await repo.getBilling(owner, '2026-08')).students[0]
  assert.ok(s.hold)
  assert.equal(s.request.reusable, false)
  await assert.rejects(repo.claimRequest(owner, input(s)), /stale|Conflicting/)
  assert.equal(s.reviewRequests[0].id, old.id)
  await assert.rejects(repo.closeRequest(owner, { requestId: old.id, revision: s.revision, month: '2026-08', providerClosed: true, dispatchSettled: true, evidence: 'Unexpected late link checked and closed in Grow; Make execution finished' }), /each Grow process/)
  await repo.closeRequest(owner, { requestId: old.id, resultId: s.reviewRequests[0].results[0].id, revision: s.revision, month: '2026-08', providerClosed: true, dispatchSettled: true, evidence: 'Unexpected late link checked and closed in Grow; Make execution finished' })
  assert.equal((await repo.getBilling(owner, '2026-08')).students[0].hold, null)
})

test('unsupported installment/currency reports require reconciliation and cannot post principal', async t => {
  const { repo, events, db } = await setup(t)
  await ready(repo, await save(repo))
  await events.receive(notification({ allPaymentsNum: '12', paymentType: '4' }), { authenticated: true })
  const report = await one(db, 'SELECT id FROM payment_events')
  await assert.rejects(repo.confirmEvent(owner, { eventId: report.id, month: '2026-08', evidence: 'Checked transaction in dashboard' }), /single-payment/)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 0)
  await repo.resolveEvent(owner, { eventId: report.id, month: '2026-08', evidence: 'Unsupported transaction reconciled separately in Grow' })
  assert.equal((await one(db, 'SELECT state FROM payment_events')).state, 'dismissed')
})


test('replaying resolved review actions cannot invalidate a later ready link', async t => {
  for (const kind of ['event', 'legacy']) {
    const { repo, events } = await setup(t)
    let s = await save(repo)
    let replay
    if (kind === 'event') {
      const old = await ready(repo, s)
      await events.receive(notification({ statusCode: '3' }), { authenticated: true })
      s = (await repo.getBilling(owner, '2026-08')).students[0]
      const action = { eventId: s.pending[0].id, month: '2026-08', evidence: 'Checked unsuccessful charge in Grow' }
      await repo.resolveEvent(owner, action)
      s = (await repo.getBilling(owner, '2026-08')).students[0]
      await repo.closeRequest(owner, { requestId: old.id, month: '2026-08', revision: s.revision, providerClosed: true, dispatchSettled: true, evidence: 'Make finished and old link closed in Grow' })
      replay = () => repo.resolveEvent(owner, action)
    } else {
      await repo.importLegacy(owner, { month: '2026-08', entries: [{ month: '2026-07', student: s.name, link: 'https://pay.example/legacy', amountAgorot: 10000 }] })
      s = (await repo.getBilling(owner, '2026-08')).students[0]
      const action = { legacyId: s.legacy[0].id, month: '2026-08', providerClosed: true, evidence: 'Historical link checked and closed in Grow' }
      await repo.resolveLegacy(owner, action)
      replay = () => repo.resolveLegacy(owner, action)
    }
    s = (await repo.getBilling(owner, '2026-08')).students[0]
    const next = await repo.claimRequest(owner, input(s))
    await repo.completeRequest(next.id, { ...result, processId: 'new-process' })
    const before = (await repo.getBilling(owner, '2026-08')).students[0]
    assert.equal(before.request.reusable, true)
    await replay()
    const after = (await repo.getBilling(owner, '2026-08')).students[0]
    assert.equal(after.request.reusable, true, kind)
    assert.equal(after.revision, before.revision, kind)
  }
})

test('batch preparation defers later items after its dispatch budget without claiming them', async t => {
  const { repo, db } = await setup(t)
  const data = await repo.saveMonth(owner, { month: '2026-08', entries: Array.from({ length: 7 }, (_, i) => ({ student: `Student ${String(i).padStart(2, '0')}`, chargeAgorot: 30000 })) })
  let clock = 0
  let calls = 0
  const result = await prepareDurableBatch(repo, owner, data.students.map(s => input(s, { studentName: s.name })), {
    webhookUrl: 'https://make.example/create', apiKey: 'test-api-key', now: () => clock,
    fetchImpl: async () => {
      const current = ++calls
      clock = 40_000
      return { ok: true, json: async () => ({ status: 1, data: { url: `https://pay.example/${current}`, paymentLinkProcessId: `batch${current}`, paymentLinkProcessToken: 'token' } }) }
    },
  })
  assert.equal(result.results.filter(r => r.state === 'deferred').length, 1)
  assert.equal(calls, 6)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_requests')).n, 6)
})

test('anonymous intake cannot hold a student or exhaust authenticated request or orphan budgets', async t => {
  const { repo, events, db } = await setup(t)
  const s = await save(repo)
  await ready(repo, s)
  for (let i = 0; i < 250; i++) await events.receive(notification({ transactionId: `anonymous${i}` }))
  await assert.rejects(events.receive(notification({ transactionId: 'anonymous-overflow' })), { status: 429 })
  const unchanged = (await repo.getBilling(owner, '2026-08')).students[0]
  assert.equal(unchanged.hold, null)
  assert.equal(unchanged.pending.length, 0)
  assert.equal(unchanged.request.reusable, true)
  await events.receive(notification({ paymentLinkProcessId: 'unknown-process' }), { authenticated: true })
  // Trusted redelivery of an anonymous fingerprint must also be admitted.
  await events.receive(notification({ transactionId: 'anonymous0' }), { authenticated: true })
  for (let i = 1; i < 100; i++) await events.receive(notification({ transactionId: `trusted${i}` }), { authenticated: true })
  await assert.rejects(events.receive(notification({ transactionId: 'trusted-overflow' }), { authenticated: true }), { status: 429 })
  const duplicate = await events.receive(notification({ transactionId: 'trusted1' }), { authenticated: true })
  assert.equal(duplicate.duplicate, true)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_events WHERE request_id IS NOT NULL')).n, 100)
  assert.equal((await repo.getBilling(owner, '2026-08')).students[0].pending.length, 100)
})

test('anonymous early receipts stay quarantined until authenticated redelivery replaces their payload', async t => {
  let approved
  const { repo, events, db } = await setup(t, {
    operationsUrl: 'https://make.example/operations',
    fetchImpl: async (_url, request) => {
      approved = JSON.parse(request.body)
      return { ok: true, json: async () => ({ version: 1, action: 'approve', jobId: approved.jobId, approved: true }) }
    },
  })
  const s = await save(repo)
  const r = await repo.claimRequest(owner, input(s))
  await events.receive(notification({ payerEmail: 'untrusted@example.com' }))
  const original = await one(db, 'SELECT * FROM payment_events')
  await repo.completeRequest(r.id, result)
  assert.equal((await one(db, 'SELECT request_id FROM payment_events')).request_id, null)
  assert.equal((await repo.getBilling(owner, '2026-08')).students[0].hold, null)
  await events.runJobs()
  await events.receive(notification({ payerEmail: 'checked@example.com' }), { authenticated: true })
  const promoted = await one(db, 'SELECT * FROM payment_events')
  assert.equal(promoted.id, original.id)
  assert.equal(promoted.forwarding_authenticated, 1)
  assert.equal(promoted.request_id, r.id)
  assert.equal(promoted.state, 'reported')
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_events')).n, 1)
  await repo.confirmEvent(owner, { eventId: promoted.id, month: '2026-08', evidence: 'Verified transaction in Grow dashboard' })
  await events.runJobs()
  assert.equal(approved.data.payerEmail, 'checked@example.com')
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 1)
})

test('ledger changes require valid revisions and reject stale writes without changing records', async t => {
  const { repo, db } = await setup(t)
  let s = await save(repo)
  const r = await ready(repo, s)
  s = (await repo.recordManual(owner, { ...input(s), actionId: crypto.randomUUID(), source: 'bank', amountAgorot: 10000, evidence: 'Bank receipt checked' })).students[0]
  const base = { studentId: s.id, month: '2026-08', evidence: 'Verified transaction in bank records', actionId: crypto.randomUUID() }
  const actions = [
    ['recordManual', { ...base, source: 'cash', amountAgorot: 10000 }],
    ['closeRequest', { ...base, requestId: r.id, providerClosed: true, dispatchSettled: true }],
    ['reversePayment', { ...base, paymentId: s.payments[0].id, amountAgorot: 5000 }],
    ['adjustInvoice', { ...base, invoiceId: s.invoices[0].id, chargeAgorot: 25000 }],
    ['openingBalance', { ...base, amountAgorot: 20000 }],
  ]
  const tables = ['students', 'invoices', 'invoice_adjustments', 'payments', 'payment_reversals', 'payment_allocations', 'payment_requests']
  const snapshot = async () => Promise.all(tables.map(table => query(db, `SELECT * FROM ${table}`)))
  const records = await snapshot()
  for (const [action, payload] of actions) {
    for (const revision of [undefined, null, '2', -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(repo[action](owner, { ...payload, revision }), { status: 400 }, `${action}: ${revision}`)
    }
    await assert.rejects(repo[action](owner, { ...payload, revision: s.revision - 1 }), /Billing changed/, action)
    assert.deepEqual(await snapshot(), records, action)
  }
})

test('ledger links carry the payer, student, profile, invoice text and preview, and are sent wrapped', async t => {
  const { repo } = await setup(t)
  const s = await save(repo, '2026-08', 30000, 'ענבר')
  const image = 'https://abc123xyz.public.blob.vercel-storage.com/preview/photo-Ab12Cd.jpg'
  const payload = input(s, { studentName: 'עינת שמש', lessonStudent: 'ענבר', paymentProfile: 'extended', invoiceDescription: 'ייעוץ - {student} - {month}', numberOfLessons: 3, previewImage: image })
  let sent
  const provider = {
    webhookUrl: 'https://make.example/create', apiKey: 'test-key', linkSecret: 'secret', baseUrl: 'https://calc.example.com',
    fetchImpl: async (_url, request) => {
      sent = JSON.parse(request.body)
      return { ok: true, json: async () => ({ status: 1, data: { url: 'https://pay.grow.link/abc~1', paymentLinkProcessId: 'process1', paymentLinkProcessToken: 'token' } }) }
    },
  }
  const prepared = await prepareDurableLink(repo, owner, payload, provider)
  assert.deepEqual({ ...sent, request_id: undefined, billing_reference: undefined }, {
    version: 1, request_id: undefined, billing_reference: undefined, amount_agorot: 30000, amount: 300,
    customer_name: 'עינת שמש', student_name: 'ענבר', phone: '0501234567',
    description: 'ייעוץ - ענבר - אוגוסט', invoice_description: 'ייעוץ - ענבר - אוגוסט', payment_profile: 'extended', number_of_lessons: 3,
  })
  const expected = { growUrl: 'https://pay.grow.link/abc~1', title: 'ייעוץ - ענבר - אוגוסט', image }
  assert.deepEqual(await readPaymentLink(Object.fromEntries(new URL(prepared.link).searchParams), 'secret'), expected)

  // The raw Grow link is what the ledger keeps; reads present it wrapped too,
  // with the fingerprint the table compares against today's details.
  const billing = await repo.getBilling(owner, '2026-08')
  const request = billing.students[0].request
  assert.equal(request.link, 'https://pay.grow.link/abc~1')
  assert.equal(request.inputs, linkInputs({ payerName: 'עינת שמש', phone: '0501234567', lessonStudent: 'ענבר', paymentProfile: 'extended', invoiceDescription: 'ייעוץ - {student} - {month}' }))
  const shown = await presentBilling(billing, provider)
  assert.deepEqual(await readPaymentLink(Object.fromEntries(new URL(shown.students[0].request.link).searchParams), 'secret'), expected)

  // A retry returns the same wrapped link without calling Make again.
  sent = null
  assert.equal((await prepareDurableLink(repo, owner, payload, provider)).link, prepared.link)
  assert.equal(sent, null)
  await assert.rejects(repo.claimRequest(owner, { ...payload, invoiceDescription: 'אחר' }), /different payment details/)
})

test('ledger links reject invalid invoice fields before claiming a request', async t => {
  const { repo, db } = await setup(t)
  const s = await save(repo)
  const provider = { webhookUrl: 'https://make.example/create', apiKey: 'test-key', fetchImpl: async () => assert.fail('Make must not be called') }
  for (const [fields, message] of [[{ paymentProfile: 'two words' }, /payment profile/], [{ numberOfLessons: -1 }, /number of lessons/], [{ invoiceDescription: 'x'.repeat(300) }, /too long/]]) {
    await assert.rejects(prepareDurableLink(repo, owner, input(s, fields), provider), message)
  }
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_requests')).n, 0)
})

test('saved calculations may add review extras and rounding, but must still add up', async t => {
  const { repo } = await setup(t)
  const calculation = { lessons: { 60: 1, 45: 0, 30: 0 }, prices: { 60: 25000, 45: 0, 30: 0 }, extraAgorot: 4100 }
  await repo.saveMonth(owner, { month: '2026-08', entries: [{ student: 'Alice Smith', chargeAgorot: 29100, calculation }] })
  await assert.rejects(repo.saveMonth(owner, { month: '2026-08', entries: [{ student: 'Bob Jones', chargeAgorot: 29200, calculation }] }), /does not match/)
  await assert.rejects(repo.saveMonth(owner, { month: '2026-08', entries: [{ student: 'Bob Jones', chargeAgorot: 20000, calculation: { ...calculation, extraAgorot: -5000 } }] }), /Invalid amount/)
})

test('provider result history keeps all processes and preserves each reviewed replay', async t => {
  const { db, repo, events } = await setup(t)
  let student = await save(repo)
  const first = await repo.claimRequest(owner, input(student))
  const second = { ...result, processId: 'result-b', link: 'https://pay.example/b' }
  const third = { ...result, processId: 'result-c', link: 'https://pay.example/c' }
  const b = notification({ paymentLinkProcessId: second.processId })
  const c = notification({ paymentLinkProcessId: third.processId })
  await events.receive(b, { authenticated: true })
  await repo.completeRequest(first.id, result)
  await repo.completeRequest(first.id, second)
  await repo.completeRequest(first.id, third)
  await events.receive(c, { authenticated: true })
  student = (await repo.getBilling(owner, '2026-08')).students[0]
  assert.deepEqual(student.request.processIds, [result.processId, second.processId, third.processId])
  assert.equal(student.pending.length, 2)
  const evidence = 'Checked each process and the original receipt in Grow'
  await repo.resolveEvent(owner, { eventId: student.pending[0].id, month: '2026-08', evidence })
  await assert.rejects(repo.confirmEvent(owner, { eventId: student.pending[0].id, month: '2026-08', evidence }), /dismissed/)
  await repo.confirmEvent(owner, { eventId: student.pending[1].id, month: '2026-08', evidence })
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 1)
  assert.equal((await one(db, "SELECT COUNT(*) AS n FROM payment_events WHERE state='dismissed'")).n, 1)
  assert.ok((await one(db, 'SELECT p.purge_after FROM integration_payloads p JOIN payment_events e ON e.id=p.id WHERE e.state=\'dismissed\'')).purge_after)
  for (const process of student.request.results) {
    const view = await repo.getBilling(owner, '2026-08')
    await repo.closeRequest(owner, {
      requestId: first.id, resultId: process.id, revision: view.students[0].revision, month: '2026-08',
      providerClosed: true, dispatchSettled: true, evidence,
    })
  }
  const cleared = (await repo.getBilling(owner, '2026-08')).students[0]
  await repo.completeRequest(first.id, third)
  const replayed = (await repo.getBilling(owner, '2026-08')).students[0]
  assert.equal(replayed.revision, cleared.revision)
  assert.equal(replayed.hold, null)
  assert.equal(replayed.request, null)
  const late = await repo.completeRequest(first.id, { ...third, processId: 'result-d' })
  assert.equal(late.state, 'needs_review')
  assert.ok((await repo.getBilling(owner, '2026-08')).students[0].hold)
})

test('a payment during Make processing leaves the new Grow link held and unsendable', async t => {
  const { repo, db } = await setup(t)
  const student = await save(repo)
  const payload = input(student)
  const response = await prepareDurableLink(repo, owner, payload, {
    webhookUrl: 'https://make.example/create', apiKey: 'test-key',
    fetchImpl: async () => {
      await repo.recordManual(owner, { studentId: student.id, revision: student.revision, month: '2026-08', actionId: 'cash-now', source: 'cash', amountAgorot: 10000, evidence: 'Received cash during Make call' })
      return { ok: true, json: async () => ({ status: 1, data: { url: result.link, paymentLinkProcessId: result.processId, paymentLinkProcessToken: result.processToken } }) }
    },
  })
  assert.equal(response.link, null)
  assert.match(response.error, /after billing changed/)
  const row = (await repo.getBilling(owner, '2026-08')).students[0]
  assert.equal(row.request.link, null)
  assert.deepEqual(row.request.processIds, [result.processId])
  assert.equal((await one(db, 'SELECT holds_slot FROM payment_requests')).holds_slot, 1)
  const retry = await prepareDurableLink(repo, owner, payload, { webhookUrl: 'https://make.example/create', apiKey: 'test-key', fetchImpl: () => assert.fail('must not dispatch') })
  assert.equal(retry.state, 'needs_review')
  assert.equal(retry.link, null)
})

test('an ambiguous process is retained for reconciliation and an unmatched receipt can be retired', async t => {
  const { repo, events, db } = await setup(t)
  const first = await ready(repo, await save(repo))
  const second = await repo.claimRequest(owner, input(await save(repo, '2026-08', 30000, 'Bob Jones')))
  await events.receive(notification(), { authenticated: true })
  await repo.completeRequest(second.id, result)
  await events.receive(notification({ transactionId: 'second-receipt' }), { authenticated: true })
  let billing = await repo.getBilling(owner, '2026-08')
  assert.equal(billing.unmatchedReports, 2)
  assert.ok(billing.students.every(student => student.hold && !student.request.reusable))
  assert.deepEqual((await query(db, 'SELECT request_id FROM payment_events')).map(row => row.request_id), [null, null])
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_request_results WHERE request_id IN (?,?)', [first.id, second.id])).n, 2)
  await repo.resolveEvent(owner, { eventId: billing.unmatchedReceipts[0].id, month: '2026-08', evidence: 'Reviewed the ambiguous receipt directly in Grow' })
  await events.receive(notification(), { authenticated: true })
  billing = await repo.getBilling(owner, '2026-08')
  assert.equal(billing.unmatchedReports, 1)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_event_resolutions')).n, 1)
})

test('link dispatch that runs out of time during the claim can retry safely', async t => {
  const { repo, db } = await setup(t)
  const payload = input(await save(repo))
  let clock = 1000
  const slow = { ...repo, async claimRequest(...args) {
    const request = await repo.claimRequest(...args)
    clock = 45000
    return request
  } }
  const options = { now: () => clock, deadline: 60000, webhookUrl: 'https://make.example/create', apiKey: 'test-key', fetchImpl: () => assert.fail('too late to dispatch') }
  const response = await prepareDurableLink(slow, owner, payload, options)
  assert.equal(response.state, 'deferred')
  assert.equal((await one(db, 'SELECT holds_slot FROM payment_requests')).holds_slot, 0)
  clock = 1000
  const retry = await prepareDurableLink(repo, owner, payload, {
    ...options, fetchImpl: async () => ({ ok: true, json: async () => ({ status: 1, data: { url: result.link, paymentLinkProcessId: result.processId, paymentLinkProcessToken: result.processToken } }) }),
  })
  assert.equal(retry.state, 'ready')
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_requests')).n, 1)
})

test('expiry sweep leaves an active approval alone and a failed acknowledgement write only retries locally', async t => {
  let clock = Date.now()
  const { repo, events, db } = await setup(t, { now: () => clock })
  await ready(repo, await save(repo))
  await events.receive(notification(), { authenticated: true })
  const payload = await one(db, 'SELECT id,expires_at FROM integration_payloads')
  await repo.confirmEvent(owner, { eventId: payload.id, month: '2026-08', evidence: 'Confirmed the receipt in Grow' })
  clock = payload.expires_at - 100
  let calls = 0
  let writeFailed = false
  const unstableDb = {
    execute: db.execute.bind(db),
    async transaction(...args) {
      const tx = await db.transaction(...args)
      const execute = tx.execute.bind(tx)
      tx.execute = statement => {
        if (!writeFailed && statement.args?.[0] === 'done') {
          writeFailed = true
          throw new Error('injected completion write failure')
        }
        return execute(statement)
      }
      return tx
    },
  }
  const worker = createPaymentEvents(unstableDb, {
    ...options, now: () => clock, operationsUrl: 'https://make.example/operations',
    fetchImpl: async (_url, request) => {
      calls++
      clock += 200
      await events.runJobs()
      assert.equal((await one(db, "SELECT state FROM integration_jobs WHERE operation='approve'")).state, 'running')
      const { jobId } = JSON.parse(request.body)
      return { ok: true, json: async () => ({ version: 1, action: 'approve', jobId, approved: true }) }
    },
  })
  await worker.runJobs()
  assert.ok(writeFailed)
  assert.equal(calls, 1)
  assert.equal((await one(db, "SELECT state FROM integration_jobs WHERE operation='approve'")).state, 'done')
})

test('an eligible pending approval that already expired never dispatches', async t => {
  let clock = Date.now()
  const { repo, events, db } = await setup(t, { now: () => clock, operationsUrl: 'https://make.example/operations', fetchImpl: () => assert.fail('expired payload dispatched') })
  await ready(repo, await save(repo))
  await events.receive(notification(), { authenticated: true })
  const payload = await one(db, 'SELECT id,expires_at FROM integration_payloads')
  await repo.confirmEvent(owner, { eventId: payload.id, month: '2026-08', evidence: 'Confirmed the receipt in Grow' })
  assert.equal((await one(db, "SELECT state FROM integration_jobs WHERE operation='approve'")).state, 'pending')
  clock = payload.expires_at
  await events.runJobs()
  const job = await one(db, "SELECT state,error FROM integration_jobs WHERE operation='approve'")
  assert.equal(job.state, 'needs_review')
  assert.match(job.error, /expired/)
})

test('upgrading past 008 preserves explicit review evidence in the audit archive', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lesson-review-audit-'))
  const db = createDatabase({ url: `file:${join(directory, 'billing.db')}` })
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
  const migrations = await readMigrations()
  await migrate(db, migrations.filter(m => m.version <= 7))
  await db.execute("INSERT INTO students(id,owner_id,display_name,revision) VALUES('audit-student','teacher@example.com','Alice Smith',1)")
  const conflict = { ...result, processId: 'audit-secondary' }
  await db.execute({ sql: `INSERT INTO payment_requests(id,owner_id,student_id,request_id,payload_hash,snapshot,revision,amount_agorot,month,state,resolution,environment,merchant,process_id,process_token,url,conflict_result)
    VALUES(?,?,?,?,?,?,?,?,?,'cancelled',?,?,?,?,?,?,?)`, args: ['audit-request', owner, 'audit-student', 'client-request', 'hash', '[]', 1, 30000, '2026-08', 'Explicit review evidence', options.environment, options.merchant, result.processId, result.processToken, result.link, JSON.stringify(conflict)] })
  await db.execute({ sql: `INSERT INTO payment_request_results(request_id,process_id,process_token,url,amount_agorot,evidence,reviewed_by,reviewed_at) VALUES(?,?,?,?,?,?,?,'2026-12-01 10:00:00')`, args: ['audit-request', conflict.processId, conflict.processToken, conflict.link, conflict.amountAgorot, 'Explicit review evidence', owner] })
  await migrate(db, migrations)
  const archived = await one(db, 'SELECT evidence,reviewed_by,reviewed_at FROM payment_result_review_archive')
  assert.deepEqual({ ...archived }, { evidence: 'Explicit review evidence', reviewed_by: owner, reviewed_at: '2026-12-01 10:00:00' })
  assert.equal((await one(db, 'SELECT reviewed_at FROM payment_request_results')).reviewed_at, null)
  assert.equal((await one(db, 'SELECT state FROM payment_requests')).state, 'needs_review')
  await migrate(db, migrations)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_result_review_archive')).n, 1)
})
