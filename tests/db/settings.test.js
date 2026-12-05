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

function operation(row, baseRevision = 0) {
  return { ...row, operationId: crypto.randomUUID(), baseRevision }
}

test('settings save with a version and refuse an outdated copy', async t => {
  const { repo } = await setup(t)
  assert.deepEqual(await repo.getAll(owner), { settings: null, choices: [], conflicts: [] })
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
  const choice = { month: '2026-11', kind: 'amount', key: 'Dana Levy' }
  const first = operation({ ...choice, value: 321.5 })
  await repo.setChoice(owner, first)
  await repo.setChoice(owner, operation({ ...choice, value: 300 }, 1))
  const excluded = { month: '2026-11', kind: 'excluded', key: 'Gil' }
  const add = operation({ ...excluded, value: true })
  await repo.setChoice(owner, add)
  await repo.setChoice(owner, operation({ ...excluded, value: null }, 1))
  assert.equal((await repo.setChoice(owner, first)).choice.value, 321.5)
  assert.equal((await repo.setChoice(owner, add)).choice.value, true)
  assert.deepEqual((await repo.getAll(owner)).choices, [
    { ...choice, value: 300, revision: 2 },
    { ...excluded, value: null, revision: 2 },
  ])
  for (const bad of [
    { month: '2026-13', kind: 'amount', key: 'Dana', value: 1 },
    { month: '2026-11', kind: 'other', key: 'Dana', value: 1 },
    { month: '2026-11', kind: 'amount', key: 'Dana', value: 1.234 },
    { month: '2026-11', kind: 'lesson', key: 'Dana', value: { 60: 1.5, 45: 0, 30: 0 } },
    { month: '2026-11', kind: 'tier', key: 'Dana', value: 'premium' },
    { month: '2026-11', kind: 'review', key: 'Dana:e1', value: { mode: 'guess' } },
  ]) await assert.rejects(repo.setChoice(owner, operation(bad)), err => err.status === 400)
})

test('fixed review amounts require money without boolean or null coercion on every write path', async t => {
  const { repo } = await setup(t)
  const row = { month: '2026-11', kind: 'review', key: 'Dana:e1' }
  const invalid = [undefined, null, true, false, '', '  ', [], {}, -1, Infinity, 'bad', 1.234]
  for (const amount of invalid) {
    const choice = { ...row, value: { mode: 'fixed', amount } }
    await assert.rejects(repo.setChoice(owner, operation(choice)), err => err.status === 400)
    await assert.rejects(repo.mergeChoices(owner, { choices: [operation(choice)], overwrite: true }), err => err.status === 400)
  }
  const imported = await repo.importLocal(owner, { settings: doc, choices: invalid.map(amount => ({ ...row, value: { mode: 'fixed', amount } })) })
  assert.equal(imported.skipped, invalid.length)
  assert.deepEqual(imported.choices, [])
  let revision = 0
  for (const amount of [0, 40.5, '0', '40.50']) {
    await repo.setChoice(owner, operation({ ...row, value: { mode: 'fixed', amount } }, revision++))
    assert.equal((await repo.getAll(owner)).choices[0].value.amount, amount)
  }
  for (const mode of ['free', 'base', 'prorata']) await repo.setChoice(owner, operation({ ...row, value: { mode } }, revision++))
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
  assert.deepEqual(first.choices, choices.map(choice => ({ ...choice, revision: 1 })))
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
  assert.deepEqual(result.choices, [{ ...good, revision: 1 }])
})

test('a blank student name is reported as missing, not too long', async t => {
  const { repo } = await setup(t)
  const err = await repo.saveSettings(owner, { doc: { customer_details: { '  ': {} } }, baseVersion: 0 }).catch(e => e)
  assert.equal(err.status, 400)
  assert.equal(err.message, 'A student name is missing.')
})

test('merged choices fill gaps, or replace and clear when overwriting', async t => {
  const { repo } = await setup(t)
  await repo.setChoice(owner, operation({ month: '2026-11', kind: 'amount', key: 'Dana', value: 100 }))
  await repo.setChoice(owner, operation({ month: '2026-11', kind: 'excluded', key: 'Gil', value: true }))
  const filled = await repo.mergeChoices(owner, { choices: [
    { month: '2026-11', kind: 'amount', key: 'Dana', value: 999 },
    { month: '2026-11', kind: 'amount', key: 'Noa', value: 50 },
    { month: '2026-11', kind: 'amount', key: 'Bad', value: -1 },
  ] })
  assert.equal(filled.skipped, 1)
  assert.deepEqual(filled.choices.filter(c => c.kind === 'amount').map(c => [c.key, c.value]), [['Dana', 100], ['Noa', 50]])
  assert.equal(filled.conflicts[0].value, 999)
  const replaced = await repo.mergeChoices(owner, { overwrite: true, choices: [
    operation({ month: '2026-11', kind: 'amount', key: 'Dana', value: 999, conflictId: filled.conflicts[0].id }, 1),
    operation({ month: '2026-11', kind: 'excluded', key: 'Gil', value: null }, 1),
  ] })
  assert.equal(replaced.skipped, 0)
  assert.deepEqual(replaced.choices.map(c => [c.kind, c.key, c.value]), [['amount', 'Dana', 999], ['amount', 'Noa', 50], ['excluded', 'Gil', null]])
})

test('a stale offline chain cannot overwrite a newer clear and exact replays preserve newer choices', async t => {
  const { repo } = await setup(t)
  const row = { month: '2026-11', kind: 'amount', key: 'Dana' }
  const first = operation({ ...row, value: 100 })
  const edit = operation({ ...row, value: 200 }, 1)
  const thenClear = operation({ ...row, value: null, previousOperationId: edit.operationId }, 1)
  await repo.setChoice(owner, first)
  await repo.setChoice(owner, operation({ ...row, value: null }, 1))
  let result = await repo.mergeChoices(owner, { choices: [edit, thenClear], overwrite: true })
  assert.equal(result.choices[0].value, null)
  assert.equal(result.choices[0].revision, 2)
  assert.equal(result.conflicts[0].value, 200)
  await repo.setChoice(owner, operation({ ...row, value: 300, conflictId: result.conflicts[0].id, keepSaved: true }, 2))
  await repo.setChoice(owner, operation({ ...row, value: 350 }, 2))
  result = await repo.mergeChoices(owner, { choices: [edit, thenClear], overwrite: true })
  assert.equal(result.choices[0].value, 350)
  assert.equal(result.choices[0].revision, 3)
  assert.equal(result.conflicts.length, 0)
  const overwrite = operation({ ...row, value: 500 }, 3)
  const clear = operation({ ...row, value: null, previousOperationId: overwrite.operationId }, 3)
  result = await repo.mergeChoices(owner, { choices: [overwrite, clear], overwrite: true })
  assert.equal(result.choices[0].value, null)
  assert.equal(result.choices[0].revision, 5)
})

test('legacy sub-agora prices import alongside intact contacts and intentional empty keyword lists', async t => {
  const { repo } = await setup(t)
  const legacy = { ...doc, lesson_keywords: [], cancelled_keywords: null, default_prices: {
    regular: { 60: 100.666, 45: 95, 30: 80 }, non_regular: { 60: 120, 45: 100, 30: 90 },
  }, custom_prices: { 'Dana Levy': { 60: 100.125, 45: 80, 30: 70 } } }
  await assert.rejects(repo.saveSettings(owner, { doc: legacy, baseVersion: 0 }), /Invalid default price/)
  const saved = await repo.importLocal(owner, { settings: legacy })
  assert.equal(saved.settings.doc.default_prices.regular['60'], 100.67)
  assert.equal(saved.settings.doc.custom_prices['Dana Levy']['60'], 100.13)
  assert.deepEqual(saved.settings.doc.customer_details, doc.customer_details)
  assert.deepEqual(saved.settings.doc.lesson_keywords, [])
  assert.equal(saved.settings.doc.cancelled_keywords, null)
  assert.deepEqual(saved.priceChanges.map(change => change.from), [100.666, 100.125])
})
