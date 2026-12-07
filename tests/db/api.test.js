import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase, one } from '../../src/api/db.js'
import { migrate } from '../../src/api/migrations.js'
import { readMigrations } from '../../scripts/migrate.js'
import { createBillingRepository } from '../../src/api/billingRepository.js'
import createLink from '../../api/create-payment-link.js'
import billing from '../../api/billing.js'
import notify from '../../api/grow-notify.js'
import resultCallback from '../../api/payment-link-result.js'
import jobs from '../../api/payment-jobs.js'
import { endpoint, storageRuntime, runtime } from '../../server/billingRuntime.js'

async function invoke(handler, { method = 'POST', body, headers = {}, query = {} } = {}) {
  const res = { headers: {}, setHeader(name, value) { this.headers[name] = value }, status(status) { this.statusCode = status; return this }, json(value) { this.body = value; return this } }
  await handler({ method, body, headers, query }, res)
  return res
}

test('endpoint preserves retryability on plain errors without exposing internal messages', async () => {
  for (const retryable of [true, false, undefined]) {
    const response = await invoke(endpoint(['POST'], async () => { throw Object.assign(new Error('private details'), { retryable }) }))
    assert.equal(response.statusCode, 500)
    assert.equal(response.body.retryable, !!retryable)
    assert.equal(response.body.error.includes('private details'), false)
  }
})

test('billing and settings accept newer schemas and refuse missing required migrations', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lesson-schema-'))
  const url = `file:${join(directory, 'settings.db')}`
  const db = createDatabase({ url })
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
  const names = ['TURSO_DATABASE_URL', 'GROW_ENVIRONMENT', 'GROW_MERCHANT_ID']
  const previous = names.map(name => process.env[name])
  t.after(() => names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i] }))
  process.env.TURSO_DATABASE_URL = url
  process.env.GROW_ENVIRONMENT = 'sandbox'
  process.env.GROW_MERCHANT_ID = 'schema-test'
  await assert.rejects(storageRuntime(), err => err.status === 503)
  await migrate(db, await readMigrations())
  await db.execute("UPDATE billing_control SET environment='sandbox',merchant='schema-test'")
  await db.execute("INSERT INTO schema_migrations(version,checksum) VALUES(999,'future-addition')")
  assert.ok((await storageRuntime()).settings)
  assert.ok((await runtime()).repository)
  await db.execute('DELETE FROM schema_migrations WHERE version=10')
  await assert.rejects(storageRuntime(), err => err.status === 503)
  await assert.rejects(runtime(), err => err.status === 503)
})

test('real API adapters authenticate batches once, persist results, and protect integration endpoints', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lesson-api-'))
  const url = `file:${join(directory, 'ledger.db')}`
  const db = createDatabase({ url })
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
  await migrate(db, await readMigrations())
  const environment = {
    TURSO_DATABASE_URL: url, GROW_ENVIRONMENT: 'sandbox', GROW_MERCHANT_ID: 'api-test', BILLING_MODE: 'live',
    ALLOWED_EMAIL: 'teacher@example.com', VITE_GOOGLE_CLIENT_ID: 'client-123', MAKE_WEBHOOK_URL: 'https://make.example/create',
    MAKE_API_KEY: 'create-api-key', PAY_LINK_SECRET: 'link-secret', BILLING_PUBLIC_ORIGIN: 'https://billing.example', MAKE_RESULT_SECRET: 'r'.repeat(32), MAKE_NOTIFY_SECRET: 'n'.repeat(32), PAYMENT_JOBS_SECRET: 'j'.repeat(32),
    PAYMENT_PAYLOAD_KEY: Buffer.alloc(32, 8).toString('base64'),
  }
  const previous = {}
  for (const [name, value] of Object.entries(environment)) { previous[name] = process.env[name]; process.env[name] = value }
  t.after(() => { for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } })
  await db.execute("UPDATE billing_control SET mode='normal',environment='sandbox',merchant='api-test',signed_off_at=CURRENT_TIMESTAMP")
  const repo = createBillingRepository(db, { mode: 'live', environment: 'sandbox', merchant: 'api-test' })
  const data = await repo.saveMonth(environment.ALLOWED_EMAIL, { month: '2026-08', entries: [{ student: 'Alice Smith', chargeAgorot: 30000 }, { student: 'Bob Jones', chargeAgorot: 40000 }] })
  let googleCalls = 0
  let makeCalls = 0
  t.mock.method(globalThis, 'fetch', async (uri, request) => {
    if (uri.startsWith('https://oauth2.googleapis.com/tokeninfo')) {
      googleCalls++
      return { ok: true, json: async () => ({ email: environment.ALLOWED_EMAIL, aud: environment.VITE_GOOGLE_CLIENT_ID, email_verified: 'true', expires_in: 3600 }) }
    }
    assert.equal(uri, environment.MAKE_WEBHOOK_URL)
    const body = JSON.parse(request.body)
    assert.equal(body.amount, body.amount_agorot / 100)
    assert.equal(body.billing_reference, body.request_id)
    makeCalls++
    const index = body.student_name === 'Alice Smith' ? 1 : 2
    return { ok: true, json: async () => ({ status: 1, data: { url: `https://pay.grow.link/result${index}`, paymentLinkProcessId: `process${index}`, paymentLinkProcessToken: 'process-token' } }) }
  })
  const headers = { authorization: 'Bearer test-token', 'x-forwarded-host': 'untrusted.example' }
  const items = data.students.map(s => ({ studentId: s.id, revision: s.revision, requestId: crypto.randomUUID(), month: '2026-08', studentName: s.name, phone: '0501234567', amount: 1 }))
  let response = await invoke(createLink, { headers, body: { items } })
  assert.equal(response.statusCode, 200)
  assert.equal(googleCalls, 1)
  assert.equal(makeCalls, 2)
  assert.deepEqual(response.body.results.map(r => r.amountAgorot), [30000, 40000])
  assert.equal(response.headers['Cache-Control'], 'no-store')
  assert.ok(response.body.results.every(r => r.link.startsWith('https://billing.example/api/pay?')))
  assert.equal((await one(db, 'SELECT COUNT(DISTINCT process_id) AS n FROM payment_requests')).n, 2)
  response = await invoke(createLink, { headers, body: { items } })
  assert.equal(googleCalls, 2)
  assert.equal(makeCalls, 2)
  assert.equal(response.body.results.every(r => r.state === 'ready'), true)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_requests')).n, 2)
  // An entered Grow link is wrapped for the signed-in teacher, outside the ledger.
  response = await invoke(createLink, { headers, body: { studentName: 'Alice Smith', phone: '0501234567', month: '2026-08', alternativeLink: 'https://pay.grow.link/entered' } })
  assert.equal(response.statusCode, 200)
  assert.ok(response.body.link.startsWith('https://billing.example/api/pay?'))
  assert.equal(makeCalls, 2)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_requests')).n, 2)
  assert.equal((await invoke(createLink, { body: { alternativeLink: 'https://pay.grow.link/entered' } })).statusCode, 401)
  assert.equal((await invoke(billing, { method: 'GET', query: { month: '2026-08' } })).statusCode, 401)
  assert.equal((await invoke(notify, { method: 'GET' })).statusCode, 405)
  const notifyHeaders = { 'x-make-notify-secret': environment.MAKE_NOTIFY_SECRET }
  assert.equal((await invoke(notify, { body: { data: 'invalid' }, headers: notifyHeaders })).statusCode, 400)
  assert.equal((await invoke(resultCallback, { headers: { 'x-make-result-secret': 'incorrect' }, body: {} })).statusCode, 401)
  assert.equal((await invoke(jobs, { headers: { 'x-payment-jobs-secret': 'incorrect' } })).statusCode, 401)
  const body = { status: 1, data: { paymentLinkProcessId: 'process1', transactionId: 'transaction1', statusCode: '2', sum: '300', transactionToken: 'callback-secret' } }
  assert.equal((await invoke(notify, { body })).statusCode, 401)
  assert.equal((await invoke(notify, { body, headers: { 'x-make-notify-secret': 'incorrect' } })).statusCode, 401)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payment_events')).n, 0)
  const received = await invoke(notify, { body, headers: notifyHeaders })
  assert.equal(received.statusCode, 200)
  assert.equal((await one(db, 'SELECT forwarding_authenticated FROM payment_events')).forwarding_authenticated, 1)
  assert.equal((await one(db, 'SELECT COUNT(*) AS n FROM payments')).n, 0)
  delete process.env.MAKE_NOTIFY_SECRET
  const anonymous = await invoke(notify, { body: { ...body, authenticated: true, data: { ...body.data, transactionId: 'anonymous1', authenticated: true } } })
  assert.equal(anonymous.statusCode, 200)
  assert.equal((await one(db, "SELECT request_id FROM payment_events WHERE transaction_id='anonymous1'")).request_id, null)
  assert.equal((await invoke(notify, { body, headers: notifyHeaders })).statusCode, 503)
  const oldTab = await invoke(createLink, { headers, body: { amount: 300, studentName: 'Alice Smith', phone: '0501234567', month: '2026-08' } })
  assert.equal(oldTab.statusCode, 400)
  assert.match(oldTab.body.error, /Reload/)
  assert.equal(makeCalls, 2)
  const saveBatch = (month, batchId, entries) => invoke(billing, { headers, body: { action: 'saveMonth', month, batchId, entries } })
  const invoiceEntries = Array.from({ length: 101 }, (_, i) => ({ student: `New Student ${i}`, studentId: null, version: null, chargeAgorot: 100 }))
  await db.execute("CREATE TRIGGER fail_second_batch BEFORE INSERT ON students WHEN NEW.display_name='New Student 100' BEGIN SELECT RAISE(ABORT, 'injected second batch failure'); END")
  assert.equal((await saveBatch('2026-09', 'first-batch', invoiceEntries.slice(0, 100))).body.savedBatchId, 'first-batch')
  assert.equal((await saveBatch('2026-09', 'second-batch', invoiceEntries.slice(100))).statusCode, 500)
  assert.equal((await one(db, "SELECT COUNT(*) AS n FROM invoices WHERE month='2026-09'")).n, 100)
  await db.execute('DROP TRIGGER fail_second_batch')
  assert.equal((await saveBatch('2026-09', 'first-batch', invoiceEntries.slice(0, 100))).body.savedBatchId, 'first-batch')
  assert.equal((await saveBatch('2026-09', 'second-batch', invoiceEntries.slice(100))).body.savedBatchId, 'second-batch')
  assert.equal((await one(db, "SELECT COUNT(*) AS n FROM invoices WHERE month='2026-09'")).n, 101)
  const alias = { student: 'Changed Name', studentId: data.students[0].id, version: null, chargeAgorot: 100 }
  await repo.addAlias(environment.ALLOWED_EMAIL, { alias: alias.student, studentId: alias.studentId, month: '2026-10' })
  await repo.removeAlias(environment.ALLOWED_EMAIL, { alias: alias.student, studentId: alias.studentId, month: '2026-10' })
  await repo.addAlias(environment.ALLOWED_EMAIL, { alias: alias.student, studentId: data.students[1].id, month: '2026-10' })
  assert.equal((await saveBatch('2026-10', 'changed-alias', [alias])).statusCode, 409)
  assert.equal((await one(db, "SELECT COUNT(*) AS n FROM invoices WHERE month='2026-10'")).n, 0)
  const accountMismatch = await invoke(billing, { method: 'GET', headers: { ...headers, 'x-billing-owner': 'old@example.com' }, query: { month: '2026-08' } })
  assert.equal(accountMismatch.statusCode, 409)
  const visible = await invoke(billing, { method: 'GET', headers, query: { month: '2026-08' } })
  assert.equal(visible.statusCode, 200)
  assert.equal(JSON.stringify(visible.body).includes('callback-secret'), false)
  assert.equal(JSON.stringify(visible.body).includes('process-token'), false)
  process.env.GROW_ENVIRONMENT = 'production'
  assert.equal((await invoke(billing, { method: 'GET', headers, query: { month: '2026-08' } })).statusCode, 503)
})

test('settings endpoint needs a Google sign-in for the same account, but not live billing', async t => {
  const { default: settings } = await import('../../api/settings.js')
  const directory = await mkdtemp(join(tmpdir(), 'lesson-settings-api-'))
  const url = `file:${join(directory, 'settings.db')}`
  const db = createDatabase({ url })
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
  await migrate(db, await readMigrations())
  // Billing is left unbound (no GROW_* values): settings must still work.
  const environment = { TURSO_DATABASE_URL: url, ALLOWED_EMAIL: 'teacher@example.com', VITE_GOOGLE_CLIENT_ID: 'client-123', GROW_ENVIRONMENT: undefined, GROW_MERCHANT_ID: undefined }
  const previous = {}
  for (const [name, value] of Object.entries(environment)) { previous[name] = process.env[name]; if (value === undefined) delete process.env[name]; else process.env[name] = value }
  t.after(() => { for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } })
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ email: 'teacher@example.com', aud: 'client-123', email_verified: 'true', expires_in: 3600 }) }))
  const headers = { authorization: 'Bearer test-token', 'x-billing-owner': 'teacher@example.com' }

  assert.equal((await invoke(settings, { method: 'GET' })).statusCode, 401)
  assert.equal((await invoke(settings, { method: 'GET', headers: { ...headers, 'x-billing-owner': 'other@example.com' } })).statusCode, 409)
  const saved = await invoke(settings, { headers, body: { action: 'saveSettings', doc: { default_message: 'שלום' }, baseVersion: 0 } })
  assert.equal(saved.statusCode, 200)
  const stale = await invoke(settings, { headers, body: { action: 'saveSettings', doc: { default_message: 'old' }, baseVersion: 0 } })
  assert.equal(stale.statusCode, 409)
  assert.deepEqual(stale.body.current, { doc: { default_message: 'שלום' }, version: 1 })
  const read = await invoke(settings, { method: 'GET', headers })
  assert.deepEqual(read.body, { settings: { doc: { default_message: 'שלום' }, version: 1 }, choices: [], conflicts: [], conflictStamp: 0 })
  const edit = { month: '2026-08', kind: 'excluded', key: 'Dana', baseRevision: 0, operationId: 'first-operation', value: true }
  assert.equal((await invoke(settings, { headers, body: { ...edit, action: 'setChoice' } })).body.choice.revision, 1)
  const clear = { ...edit, baseRevision: 1, operationId: 'clear-operation', value: null }
  assert.equal((await invoke(settings, { headers, body: { action: 'mergeChoices', overwrite: true, choices: [clear] } })).body.choices[0].value, null)
  const replay = await invoke(settings, { headers, body: { ...edit, action: 'setChoice' } })
  assert.equal(replay.body.choice.value, true)
  assert.equal(replay.body.choices[0].value, null)
  assert.equal(replay.body.choices[0].revision, 2)
  assert.equal((await invoke(settings, { headers, body: { action: 'dropTables' } })).statusCode, 400)
})

test('Google rejects unverified email and distinguishes outages from invalid tokens', async () => {
  const { verifyCaller } = await import('../../src/api/verifyCaller.js')
  const options = { allowedEmail: 'teacher@example.com', clientId: 'client-123' }
  const body = { email: options.allowedEmail, aud: options.clientId, expires_in: '3600' }
  for (const verification of [undefined, false, 'false', 1]) {
    await assert.rejects(verifyCaller('token', { ...options, fetchImpl: async () => Response.json({ ...body, email_verified: verification }) }), { status: 403 })
  }
  for (const status of [429, 503]) {
    await assert.rejects(verifyCaller('token', { ...options, fetchImpl: async () => new Response('', { status }) }), { status: 503, retryable: true })
  }
  await assert.rejects(verifyCaller('token', { ...options, fetchImpl: async () => ({ ok: true, json() { throw new DOMException('Timed out', 'AbortError') } }) }), { status: 503, retryable: true })
})
