import { assertEquals, assertRejects } from '@std/assert'
import { ALTERNATIVE_LINKS_SAVED, loadAlternativeLinks, saveAlternativeLink, usableAlternativeLink } from '../src/lib/alternativeLinks.js'
import { loadLegacyPaymentLinks } from '../src/lib/payments.js'

function makeStub() {
  const map = new Map()
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) }
}
const DAY = 24 * 60 * 60 * 1000
const entry = (savedAt, link = 'https://calc.example.com/api/pay?a') => ({ link, inputs: 'inputs', version: 1, agorot: 100, savedAt })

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
  const blocked = { getItem() { throw new DOMException('denied', 'SecurityError') }, setItem() { throw new Error('unreachable') } }
  assertEquals(await loadAlternativeLinks('t@example.com', blocked), {})
})

// Value: protects=a store that can't be read fails the save instead of being replaced by the one new entry; fails_when=the save reuses loadAlternativeLinks' {} fallback and wipes the account's other links; why_new=code review of the CodeRabbit fixes on PR 24; seam=none
Deno.test('a save does not overwrite a store it could not read', async () => {
  const storage = makeStub()
  await saveAlternativeLink('t@example.com', '2026-12:Dana', entry(DAY), storage)
  const getItem = storage.getItem
  storage.getItem = () => { throw new DOMException('denied', 'SecurityError') }
  await assertRejects(() => saveAlternativeLink('t@example.com', '2026-12:Noa', entry(DAY), storage), DOMException)
  storage.getItem = getItem
  assertEquals(Object.keys(await loadAlternativeLinks('t@example.com', storage)), ['2026-12:Dana'])
})

// Value: protects=a calculator mounted while a save was in flight learns the link exists, and two saves for one account keep both entries; fails_when=the saved event is no longer dispatched or the read-modify-write loses an entry; why_new=CodeRabbit on PR 24 (navigation and concurrent saves); seam=window event
Deno.test('saving announces the account and keeps concurrent entries', async () => {
  const storage = makeStub()
  const owners = []
  const listener = (event) => owners.push(event.detail.owner)
  globalThis.addEventListener(ALTERNATIVE_LINKS_SAVED, listener)
  try {
    await Promise.all([
      saveAlternativeLink('t@example.com', '2026-12:Dana', entry(DAY), storage),
      saveAlternativeLink('t@example.com', '2026-12:Noa', entry(DAY), storage),
    ])
  } finally {
    globalThis.removeEventListener(ALTERNATIVE_LINKS_SAVED, listener)
  }
  assertEquals(owners, ['t@example.com', 't@example.com'])
  assertEquals(Object.keys(await loadAlternativeLinks('t@example.com', storage)).sort(), ['2026-12:Dana', '2026-12:Noa'])
})

// Value: protects=a saved link is only offered while it still fits; fails_when=a link for other details, a changed invoice, a changed or paid balance, or a zero charge is offered; why_new=entered links are kept in the browser, amount added after CodeRabbit on PR 24; seam=none
Deno.test('usableAlternativeLink checks inputs, invoice version and the amount owed', () => {
  const saved = entry(0)
  const student = { currentVersion: 1 }
  assertEquals(usableAlternativeLink(saved, 'inputs', student, 100), saved)
  assertEquals(usableAlternativeLink(saved, 'other', student, 100), null)
  assertEquals(usableAlternativeLink(saved, 'inputs', { ...student, currentVersion: 2 }, 100), null)
  assertEquals(usableAlternativeLink(saved, 'inputs', student, 50), null)
  assertEquals(usableAlternativeLink({ ...saved, agorot: 0 }, 'inputs', student, 0), null)
  assertEquals(usableAlternativeLink({ ...saved, agorot: undefined }, 'inputs', student, 100), null)
  assertEquals(usableAlternativeLink({ ...saved, version: null }, 'inputs', undefined, 100), { ...saved, version: null })
  assertEquals(usableAlternativeLink(undefined, 'inputs', student, 100), null)
})
