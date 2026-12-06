import { assertEquals } from '@std/assert'
import { paymentStatus, summarizePayments, attentionCount, monthLabel, previousMonth, formatShekels } from '../src/lib/billing.js'
import { buildReminderMessage } from '../src/lib/whatsapp.js'

const MONTH = '2026-11'
const student = (overrides = {}) => ({
  id: 's1', name: 'Dana Levi', aliases: ['Dana Levi'], revision: 1, hold: null,
  invoices: [], payments: [], pending: [], legacy: [], reviewRequests: [], request: null,
  currentAgorot: 0, currentVersion: null, paidAgorot: 0, priorAgorot: 0, remainingAgorot: 0,
  ...overrides,
})
const invoice = (month, chargeAgorot, paidAgorot = 0) => ({ id: `i-${month}`, month, chargeAgorot, paidAgorot, version: 1 })

Deno.test('paid: billed this month and nothing left, with the latest payment source', () => {
  const s = student({ invoices: [invoice(MONTH, 30000, 30000)], payments: [{ id: 'p2', source: 'cash', netAgorot: 30000 }, { id: 'p1', source: 'grow', netAgorot: 10000 }] })
  assertEquals(paymentStatus(s, MONTH), { status: 'paid', detail: 'by cash' })
})

Deno.test('partial payment of this month stays waiting and says what is left', () => {
  const s = student({ invoices: [invoice(MONTH, 60000, 20000)], remainingAgorot: 40000 })
  assertEquals(paymentStatus(s, MONTH), { status: 'waiting', detail: '₪200 paid, ₪400 left' })
})

Deno.test('waiting: only this month unpaid, with or without a link', () => {
  const s = student({ invoices: [invoice(MONTH, 45000)], remainingAgorot: 45000 })
  assertEquals(paymentStatus(s, MONTH).detail, 'No link yet')
  assertEquals(paymentStatus({ ...s, request: { link: 'https://pay' } }, MONTH), { status: 'waiting', detail: 'Link ready' })
})

Deno.test('overdue: any balance from an earlier month, dated by the earliest unpaid one', () => {
  const s = student({ invoices: [invoice('2026-09', 30000, 30000), invoice('2026-10', 30000), invoice(MONTH, 30000)], priorAgorot: 30000, remainingAgorot: 60000 })
  assertEquals(paymentStatus(s, MONTH), { status: 'overdue', detail: 'since Oct' })
  const lastYear = student({ invoices: [invoice('2025-12', 30000)], priorAgorot: 30000, remainingAgorot: 30000 })
  assertEquals(paymentStatus(lastYear, MONTH).detail, 'since Dec 2025')
  const opening = student({ invoices: [invoice('0001-01', 30000)], priorAgorot: 30000, remainingAgorot: 30000 })
  assertEquals(paymentStatus(opening, MONTH).detail, 'from an opening balance')
})

Deno.test('check wins over every balance: pending report, hold, old link', () => {
  const owed = { invoices: [invoice(MONTH, 30000)], remainingAgorot: 30000 }
  assertEquals(paymentStatus(student({ ...owed, pending: [{ id: 'e' }], hold: 'x' }), MONTH), { status: 'check', detail: 'Reported in Grow, not confirmed' })
  assertEquals(paymentStatus(student({ ...owed, hold: 'Unapplied credit' }), MONTH), { status: 'check', detail: 'On hold' })
  assertEquals(paymentStatus(student({ legacy: [{ id: 'l', month: '2026-01' }] }), MONTH).status, 'check')
})

Deno.test('not billed: history but no invoice this month; inactive: no history at all', () => {
  assertEquals(paymentStatus(student({ invoices: [invoice('2026-10', 30000, 30000)] }), MONTH).status, 'not_billed')
  assertEquals(paymentStatus(student(), MONTH).status, 'inactive')
})

Deno.test('summary orders overdue, check, waiting, paid, not billed and hides inactive', () => {
  const students = [
    student({ id: 'paid', name: 'Paid', invoices: [invoice(MONTH, 100, 100)] }),
    student({ id: 'idle', name: 'Idle' }),
    student({ id: 'wait-small', name: 'Small', invoices: [invoice(MONTH, 100)], remainingAgorot: 100 }),
    student({ id: 'wait-big', name: 'Big', invoices: [invoice(MONTH, 900)], remainingAgorot: 900 }),
    student({ id: 'check', name: 'Check', hold: 'x' }),
    student({ id: 'over', name: 'Over', invoices: [invoice('2026-10', 500)], priorAgorot: 500, remainingAgorot: 500 }),
    student({ id: 'none', name: 'None', invoices: [invoice('2026-10', 100, 100)] }),
  ]
  const summary = summarizePayments(students, MONTH)
  assertEquals(summary.rows.map(r => r.student.id), ['over', 'check', 'wait-big', 'wait-small', 'paid', 'none'])
  assertEquals(summary.outstandingAgorot, 1500)
  assertEquals(summary.counts, { overdue: 1, check: 1, waiting: 2, paid: 1, not_billed: 1 })
  // Billed in October, not yet in November.
  assertEquals(summary.unbilled, 2)
})

Deno.test('attention counts unmatched reports once, acknowledgements and old links each', () => {
  assertEquals(attentionCount(null), 0)
  assertEquals(attentionCount({ unmatchedReports: 4, integrationNotices: [{}, {}], students: [student({ legacy: [{}, {}] }), student()] }), 5)
})

Deno.test('month helpers and amounts', () => {
  assertEquals(monthLabel('2026-11'), 'November 2026')
  assertEquals(previousMonth('2026-01'), '2025-12')
  assertEquals(formatShekels(215000), '2,150')
  assertEquals(formatShekels(60050), '600.50')
})

Deno.test('reminder includes the link when ready and drops the placeholder otherwise', () => {
  const withLink = buildReminderMessage('Dana Levi', 600, 'https://pay.example/x')
  assertEquals(withLink.includes('https://pay.example/x'), true)
  assertEquals(withLink.startsWith('היי Dana :)'), true)
  const without = buildReminderMessage('Dana Levi', 600)
  assertEquals(without.includes('{link}'), false)
  assertEquals(without.includes('₪600'), true)
})
