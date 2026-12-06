import { afterEach, expect, it, vi } from 'vitest'
import { acknowledgeRemotePriceReview } from '../../src/lib/settingsClient.js'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('times out a stalled acknowledgement and accepts a retry after an uncertain commit', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn().mockReturnValueOnce(new Promise(() => {})).mockResolvedValue({ ok: true, json: async () => ({ doc: { price_review: null }, version: 3 }) })
  vi.stubGlobal('fetch', fetch)
  const first = acknowledgeRemotePriceReview(async () => 'token', 'teacher@example.com', {}).catch(e => e)
  await vi.advanceTimersByTimeAsync(10_000)
  expect((await first).message).toMatch(/timed out/)
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
  expect((await acknowledgeRemotePriceReview(async () => 'token', 'teacher@example.com', {})).version).toBe(3)
})

it('bounds token acquisition and prevents a late token from sending the request', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  let finish
  const pending = acknowledgeRemotePriceReview(() => new Promise(resolve => { finish = resolve }), 'teacher@example.com', {}).catch(e => e)
  await vi.advanceTimersByTimeAsync(10_000)
  expect((await pending).message).toMatch(/timed out/)
  finish('token')
  await vi.advanceTimersByTimeAsync(0)
  expect(fetch).not.toHaveBeenCalled()
})
