import { assertEquals } from '@std/assert'
import { loadCalculation, saveCalculation } from '../src/lib/calculationStore.js'

function makeStub() {
  const map = new Map()
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) }
}

const calculation = {
  rows: [{ student: 'Alice', student_type: 'regular', lessons_60: 2, lessons_45: 0, lessons_30: 0, review_items: [] }],
  summary: { month: '2026-03', students: 1, total_amount_due: 400 },
  calculatedWith: { calendar_id: 'primary' },
}

// Value: protects=a calculated table survives closing the site and comes back for the same account only; fails_when=the store keys by something other than the account, or drops a field the table needs; why_new=calculation used to live only in memory; seam=storage stub
Deno.test('saveCalculation + loadCalculation: round-trips per account', async () => {
  const stub = makeStub()
  await saveCalculation('a@example.com', calculation, stub)
  assertEquals(await loadCalculation('a@example.com', stub), calculation)
  assertEquals(await loadCalculation('b@example.com', stub), null)
})

Deno.test('loadCalculation: unreadable or malformed data loads as nothing', async () => {
  const stub = makeStub()
  await saveCalculation('a@example.com', calculation, stub)
  const [key] = stub.map.keys()
  stub.setItem(key, '{not json')
  assertEquals(await loadCalculation('a@example.com', stub), null)
  stub.setItem(key, JSON.stringify({ rows: 'x', summary: {} }))
  assertEquals(await loadCalculation('a@example.com', stub), null)
})

// Value: protects=the last table calculated is the one restored, even when saves overlap; fails_when=an older save's digest finishes last and overwrites the newer table; why_new=App starts a save on every change without waiting; seam=crypto.subtle.digest gated so the older save's hash finishes last
Deno.test('saveCalculation: overlapping saves for an account keep the newest', async () => {
  const stub = makeStub()
  const newer = { ...calculation, summary: { ...calculation.summary, month: '2026-04' } }
  const otherAccount = { ...calculation, summary: { ...calculation.summary, month: '2026-05' } }
  const realDigest = crypto.subtle.digest
  let release
  const gate = new Promise(resolve => { release = resolve })
  let calls = 0
  Object.defineProperty(crypto.subtle, 'digest', {
    configurable: true,
    value: async (...args) => {
      if (calls++ === 0) await gate
      return realDigest.apply(crypto.subtle, args)
    },
  })
  try {
    const older = saveCalculation('a@example.com', calculation, stub)
    await saveCalculation('b@example.com', otherAccount, stub)
    await saveCalculation('a@example.com', newer, stub)
    release()
    await older
  } finally {
    delete crypto.subtle.digest
  }
  assertEquals(crypto.subtle.digest, realDigest)
  assertEquals(await loadCalculation('a@example.com', stub), newer)
  assertEquals(await loadCalculation('b@example.com', stub), otherAccount)
})
