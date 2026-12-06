import { test } from 'node:test'
import assert from 'node:assert/strict'
import { billingRequest } from '../../src/lib/billingClient.js'

test('aborting while refreshing a token prevents the old account request from being sent', async t => {
  let release
  const token = new Promise(resolve => { release = resolve })
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; return { ok: true, json: async () => ({}) } })
  const controller = new AbortController()
  const request = billingRequest(() => token, '/api/billing', { action: 'importLegacy' }, { owner: 'old@example.com', signal: controller.signal })
  controller.abort()
  release('new-account-token')
  await assert.rejects(request, { name: 'AbortError' })
  assert.equal(calls, 0)
})

test('link request identity is stable with denied storage and honors an older stored ID', async () => {
  const { durableRequestId } = await import('../../src/lib/billingClient.js')
  const input = { studentId: '123', revision: 4, amount: 1200 }
  const blocked = { getItem() { throw new Error('storage denied') } }
  const owner = 'fixture@example.com'
  const key = await durableRequestId(owner, input, blocked)
  assert.equal(key, await durableRequestId(owner, { amount: 1200, revision: 4, studentId: '123' }, blocked))
  assert.notEqual(key, await durableRequestId(owner, { ...input, revision: 5 }, blocked))
  assert.equal(await durableRequestId(owner, input, { getItem: () => 'legacy-request-id' }), 'legacy-request-id')
})
