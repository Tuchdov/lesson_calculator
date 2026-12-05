import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../../src/api/db.js'
import { migrate } from '../../src/api/migrations.js'
import { readMigrations } from '../../scripts/migrate.js'
import { createSettingsRepository } from '../../src/api/settingsRepository.js'

const owner = 'teacher@example.com'
async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'lesson-settings-'))
  const db = createDatabase({ url: `file:${join(directory, 'settings.db')}` })
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
  await migrate(db, await readMigrations())
  // No billing_control binding: settings must not need billing to be set up.
  return { db, repo: createSettingsRepository(db) }
}
const doc = { custom_prices: { 'Dana Levy': { regular: { 60: 200, 45: 150, 30: 100 }, non_regular: { 60: 250, 45: 180, 30: 120 } } }, customer_details: { 'Dana Levy': { phone: '050-1234567', message: 'שלום {payer}' } }, default_message: 'היי', student_merges: {} }

test('settings save with a version and refuse an outdated copy', async t => {
  const { repo } = await setup(t)
  assert.deepEqual(await repo.getAll(owner), { settings: null, choices: [] })
  const first = await repo.saveSettings(owner, { doc, baseVersion: 0 })
  assert.equal(first.version, 1)
  await repo.saveSettings(owner, { doc: { ...doc, default_message: 'newer' }, baseVersion: 1 })
  const stale = await repo.saveSettings(owner, { doc: { ...doc, default_message: 'older tab' }, baseVersion: 1 }).catch(e => e)
  assert.equal(stale.status, 409)
  assert.deepEqual(stale.current, { doc: { ...doc, default_message: 'newer' }, version: 2 })
  assert.equal((await repo.getAll(owner)).settings.doc.default_message, 'newer')
  assert.equal((await repo.getAll('someone@example.com')).settings, null)
})

test('settings reject unknown keys, bad prices and oversized documents', async t => {
  const { repo } = await setup(t)
  for (const bad of [{ secret: 1 }, { custom_prices: { Dana: { regular: { 60: -5 } } } }, { default_message: 'x'.repeat(300_000) }, { customer_details: { ['x'.repeat(200)]: {} } }]) {
    await assert.rejects(repo.saveSettings(owner, { doc: bad, baseVersion: 0 }), err => err.status === 400)
  }
})

test('choices upsert, clear with null and validate per kind', async t => {
  const { repo } = await setup(t)
  await repo.setChoice(owner, { month: '2026-11', kind: 'amount', key: 'Dana Levy', value: 321.5 })
  await repo.setChoice(owner, { month: '2026-11', kind: 'amount', key: 'Dana Levy', value: 300 })
  await repo.setChoice(owner, { month: '2026-11', kind: 'review', key: 'Dana Levy:e1', value: { mode: 'fixed', amount: 40 } })
  await repo.setChoice(owner, { month: '2026-11', kind: 'excluded', key: 'Gil', value: true })
  await repo.setChoice(owner, { month: '2026-11', kind: 'excluded', key: 'Gil', value: null })
  assert.deepEqual((await repo.getAll(owner)).choices, [
    { month: '2026-11', kind: 'amount', key: 'Dana Levy', value: 300 },
    { month: '2026-11', kind: 'review', key: 'Dana Levy:e1', value: { mode: 'fixed', amount: 40 } },
  ])
  for (const bad of [
    { month: '2026-13', kind: 'amount', key: 'Dana', value: 1 },
    { month: '2026-11', kind: 'other', key: 'Dana', value: 1 },
    { month: '2026-11', kind: 'amount', key: 'Dana', value: 1.234 },
    { month: '2026-11', kind: 'lesson', key: 'Dana', value: { 60: 1.5, 45: 0, 30: 0 } },
    { month: '2026-11', kind: 'tier', key: 'Dana', value: 'premium' },
    { month: '2026-11', kind: 'review', key: 'Dana:e1', value: { mode: 'guess' } },
  ]) await assert.rejects(repo.setChoice(owner, bad), err => err.status === 400)
})

test('fixed review amounts require money without boolean or null coercion on every write path', async t => {
  const { repo } = await setup(t)
  const row = { month: '2026-11', kind: 'review', key: 'Dana:e1' }
  const invalid = [undefined, null, true, false, '', '  ', [], {}, -1, Infinity, 'bad', 1.234]
  for (const amount of invalid) {
    const choice = { ...row, value: { mode: 'fixed', amount } }
    await assert.rejects(repo.setChoice(owner, choice), err => err.status === 400)
    const merged = await repo.mergeChoices(owner, { choices: [choice], overwrite: true })
    assert.equal(merged.skipped, 1)
    assert.deepEqual(merged.choices, [])
  }
  const imported = await repo.importLocal(owner, { settings: doc, choices: invalid.map(amount => ({ ...row, value: { mode: 'fixed', amount } })) })
  assert.equal(imported.skipped, invalid.length)
  assert.deepEqual(imported.choices, [])
  for (const amount of [0, 40.5, '0', '40.50']) {
    await repo.setChoice(owner, { ...row, value: { mode: 'fixed', amount } })
    assert.equal((await repo.getAll(owner)).choices[0].value.amount, amount)
  }
  for (const mode of ['free', 'base', 'prorata']) await repo.setChoice(owner, { ...row, value: { mode } })
})

test('settings enforce the UTF-8 byte limit and validate nested customer details and merges', async t => {
  const { repo } = await setup(t)
  await repo.saveSettings(owner, { doc: { default_message: 'א'.repeat(100_000) }, baseVersion: 0 })
  for (const bad of [
    { default_message: 'א'.repeat(140_000) },
    ...[null, true, 4, 'phone', [], { phone: 123 }, { message: {} }].map(value => ({ customer_details: { Dana: value } })),
    ...[null, true, 4, '', [null], [{ into: 1 }], { into: 'Noa', from: '2026-13' }, { into: 'Noa', until: 1 }, { into: 'Noa', from: '2026-11', until: '2026-10' }].map(value => ({ student_merges: { Dana: value } })),
  ]) {
    await assert.rejects(repo.saveSettings(owner, { doc: bad, baseVersion: 1 }), err => err.status === 400)
    await assert.rejects(repo.importLocal('other@example.com', { settings: bad }), err => err.status === 400)
  }
  const merges = { Legacy: 'Noa', Single: { into: 'Noa' }, Dana: [{ into: 'Noa', from: '2026-11', until: '2026-12' }], Removed: [] }
  const saved = await repo.saveSettings(owner, { doc: { ...doc, student_merges: merges }, baseVersion: 1 })
  assert.deepEqual(saved.doc.student_merges, merges)
})

test('a browser import fills an empty account once and never overwrites', async t => {
  const { repo } = await setup(t)
  const choices = [{ month: '2026-10', kind: 'lesson', key: 'Dana Levy', value: { 60: 3, 45: 0, 30: 0 } }]
  const first = await repo.importLocal(owner, { settings: doc, choices })
  assert.equal(first.imported, true)
  assert.deepEqual(first.settings, { doc, version: 1 })
  assert.deepEqual(first.choices, choices)
  const second = await repo.importLocal(owner, { settings: { ...doc, default_message: 'other browser' }, choices: [] })
  assert.equal(second.imported, false)
  assert.equal(second.settings.doc.default_message, 'היי')
})

test('an import leaves out entries the server cannot store instead of refusing everything', async t => {
  const { repo } = await setup(t)
  const good = { month: '2026-10', kind: 'amount', key: 'Dana Levy', value: 200 }
  const result = await repo.importLocal(owner, {
    settings: { ...doc, customer_details: { ...doc.customer_details, ' ': { phone: '1' }, ['x'.repeat(200)]: {} } },
    choices: [good, { month: 'bad', kind: 'amount', key: 'A', value: 1 }, { month: '2026-10', kind: 'amount', key: 'Gil', value: -50 }, { month: '2026-10', kind: 'lesson', key: 'Gil', value: { 60: 2000, 45: 0, 30: 0 } }],
  })
  assert.equal(result.imported, true)
  assert.equal(result.skipped, 5)
  assert.deepEqual(result.settings.doc.customer_details, doc.customer_details)
  assert.deepEqual(result.choices, [good])
})

test('a blank student name is reported as missing, not too long', async t => {
  const { repo } = await setup(t)
  const err = await repo.saveSettings(owner, { doc: { customer_details: { '  ': {} } }, baseVersion: 0 }).catch(e => e)
  assert.equal(err.status, 400)
  assert.equal(err.message, 'A student name is missing.')
})

test('merged choices fill gaps, or replace and clear when overwriting', async t => {
  const { repo } = await setup(t)
  await repo.setChoice(owner, { month: '2026-11', kind: 'amount', key: 'Dana', value: 100 })
  await repo.setChoice(owner, { month: '2026-11', kind: 'excluded', key: 'Gil', value: true })
  const filled = await repo.mergeChoices(owner, { choices: [
    { month: '2026-11', kind: 'amount', key: 'Dana', value: 999 },
    { month: '2026-11', kind: 'amount', key: 'Noa', value: 50 },
    { month: '2026-11', kind: 'amount', key: 'Bad', value: -1 },
  ] })
  assert.equal(filled.skipped, 1)
  assert.deepEqual(filled.choices.filter(c => c.kind === 'amount').map(c => [c.key, c.value]), [['Dana', 100], ['Noa', 50]])
  const replaced = await repo.mergeChoices(owner, { overwrite: true, choices: [
    { month: '2026-11', kind: 'amount', key: 'Dana', value: 999 },
    { month: '2026-11', kind: 'excluded', key: 'Gil', value: null },
  ] })
  assert.equal(replaced.skipped, 0)
  assert.deepEqual(replaced.choices.map(c => [c.kind, c.key, c.value]), [['amount', 'Dana', 999], ['amount', 'Noa', 50]])
})
