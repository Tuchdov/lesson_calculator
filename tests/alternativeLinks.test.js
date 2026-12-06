import { assertEquals } from '@std/assert'
import { loadAlternativeLinks, saveAlternativeLink, usableAlternativeLink } from '../src/lib/alternativeLinks.js'
import { loadLegacyPaymentLinks } from '../src/lib/payments.js'

function makeStub() {
  const map = new Map()
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) }
}
const DAY = 24 * 60 * 60 * 1000
const entry = (savedAt, link = 'https://calc.example.com/api/pay?a') => ({ link, inputs: 'inputs', version: 1, savedAt })

// Value: protects=an entered link survives a reload, replaces the student's earlier one, and never lands in the store useBilling imports as historical links; fails_when=it is saved under vocalCalc:paymentLinks: (putting the student on hold) or not saved at all; why_new=entered links are kept in the browser; seam=none
Deno.test('alternative links round-trip per account, apart from historical links', async () => {
  const storage = makeStub()
  await saveAlternativeLink('t@example.com', '2026-12:Dana', entry(10 * DAY), storage)
  await saveAlternativeLink('t@example.com', '2026-12:Dana', entry(11 * DAY, 'https://calc.example.com/api/pay?b'), storage)
  assertEquals(await loadAlternativeLinks('t@example.com', storage), { '2026-12:Dana': entry(11 * DAY, 'https://calc.example.com/api/pay?b') })
  assertEquals(await loadAlternativeLinks('other@example.com', storage), {})
  assertEquals(await loadLegacyPaymentLinks('t@example.com', storage), {})
})

// Value: protects=old entries are pruned and an unreadable store doesn't break the page; fails_when=the store grows forever or a corrupt value throws; why_new=entered links are kept in the browser; seam=none
Deno.test('alternative links drop entries older than 90 days and read corrupt storage as empty', async () => {
  const storage = makeStub()
  await saveAlternativeLink('t@example.com', '2026-08:Old', entry(0), storage)
  await saveAlternativeLink('t@example.com', '2026-12:New', entry(91 * DAY), storage)
  assertEquals(Object.keys(await loadAlternativeLinks('t@example.com', storage)), ['2026-12:New'])
  for (const value of storage.map.keys()) storage.map.set(value, '{not json')
  assertEquals(await loadAlternativeLinks('t@example.com', storage), {})
})

// Value: protects=a saved link is only offered while it still fits; fails_when=a link for other details, a changed invoice or a paid balance is offered; why_new=entered links are kept in the browser; seam=none
Deno.test('usableAlternativeLink checks inputs, invoice version and the balance', () => {
  const saved = entry(0)
  const student = { currentVersion: 1, remainingAgorot: 100 }
  assertEquals(usableAlternativeLink(saved, 'inputs', student), saved)
  assertEquals(usableAlternativeLink(saved, 'other', student), null)
  assertEquals(usableAlternativeLink(saved, 'inputs', { ...student, currentVersion: 2 }), null)
  assertEquals(usableAlternativeLink(saved, 'inputs', { ...student, remainingAgorot: 0 }), null)
  assertEquals(usableAlternativeLink({ ...saved, version: null }, 'inputs', undefined), { ...saved, version: null })
  assertEquals(usableAlternativeLink(undefined, 'inputs', student), null)
})
