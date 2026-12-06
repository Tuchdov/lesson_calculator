import { assertEquals } from '@std/assert'
import {
  resolveRowPrices,
  effectiveStudentType,
  computeLessonAmount,
  baseLessonPrice,
  proRataPrice,
  computeRowAmount,
  reviewKey,
  detailsFor,
  defaultReviewMode,
  totalLessons,
  billedLessonCount,
  payerName,
  lessonStudentName,
  applyLessonOverride,
  splitExcluded,
} from '../src/lib/rowPricing.js'
import { invoiceRecord, invoiceRecordName } from '../src/lib/payments.js'

const CONFIG = { prices: { regular: { '60': 260, '45': 210, '30': 190 }, non_regular: { '60': 280, '45': 230, '30': 210 } } }

Deno.test('resolveRowPrices: falls back to config defaults with no custom price', () => {
  assertEquals(resolveRowPrices('Alice', true, CONFIG, undefined), { '60': 260, '45': 210, '30': 190 })
  assertEquals(resolveRowPrices('Alice', false, CONFIG, undefined), { '60': 280, '45': 230, '30': 210 })
})

Deno.test('resolveRowPrices: flat custom price object overrides all durations', () => {
  const custom = { '60': 300, '45': 250, '30': 220 }
  assertEquals(resolveRowPrices('Alice', true, CONFIG, custom), custom)
})

Deno.test('resolveRowPrices: tiered custom price selects by regularity and fills missing durations from defaults', () => {
  const custom = { regular: { '60': 300 } }
  assertEquals(resolveRowPrices('Alice', true, CONFIG, custom), { '60': 300, '45': 210, '30': 190 })
})

Deno.test('resolveRowPrices: tiered custom price falls back to the other tier when the matching one is absent, filling missing durations from the row\'s own tier defaults', () => {
  const custom = { non_regular: { '60': 300 } }
  assertEquals(resolveRowPrices('Alice', true, CONFIG, custom), { '60': 300, '45': 210, '30': 190 })
})

// Regression guard for a code-review finding: an incomplete flat custom price
// (e.g. only the 60-minute field filled in on the Custom Prices page) must
// fall back to config defaults, not be returned as-is with missing durations
// — computeLessonAmount would otherwise multiply by Number(undefined) = NaN,
// silently failing isValidAmount and dropping the student from prepare-all.
Deno.test('resolveRowPrices: an incomplete flat custom price (missing a duration) falls back to defaults instead of producing NaN downstream', () => {
  const custom = { '60': 300 }
  const prices = resolveRowPrices('Alice', true, CONFIG, custom)
  assertEquals(prices, { '60': 260, '45': 210, '30': 190 })
  const amount = computeLessonAmount({ lessons_60: 1, lessons_45: 1, lessons_30: 0 }, prices)
  assertEquals(Number.isFinite(amount), true)
})

Deno.test('computeLessonAmount: sums lessons across all three durations', () => {
  const row = { lessons_60: 2, lessons_45: 1, lessons_30: 0 }
  const prices = { '60': 260, '45': 210, '30': 190 }
  assertEquals(computeLessonAmount(row, prices), 2 * 260 + 1 * 210)
})

Deno.test('computeLessonAmount: rounds to 2 decimal places', () => {
  const row = { lessons_60: 1, lessons_45: 0, lessons_30: 0 }
  const prices = { '60': 100.005, '45': 0, '30': 0 }
  assertEquals(computeLessonAmount(row, prices), 100.01)
})

Deno.test('computeLessonAmount: zero lessons yields zero', () => {
  const row = { lessons_60: 0, lessons_45: 0, lessons_30: 0 }
  const prices = { '60': 260, '45': 210, '30': 190 }
  assertEquals(computeLessonAmount(row, prices), 0)
})

// Value: protects=number_of_lessons sent to Make and the WhatsApp {lessons} token; fails_when=a duration tier is dropped from the sum (30-min-only student reports 0); why_new=totalLessons is new; seam=none
Deno.test('totalLessons: counts every duration tier, including a 30-min-only row', () => {
  assertEquals(totalLessons({ lessons_60: 1, lessons_45: 2, lessons_30: 4 }), 7)
  assertEquals(totalLessons({ lessons_60: 0, lessons_45: 0, lessons_30: 3 }), 3)
  assertEquals(totalLessons({ lessons_60: 0, lessons_45: 0, lessons_30: 0 }), 0)
})

// ── review items ────────────────────────────────────────────────────────────

const PRICES = { '60': 240, '45': 200, '30': 180 }

Deno.test('baseLessonPrice: the longest standard lesson inside the event, 0 below 30 min', () => {
  assertEquals(baseLessonPrice(75, PRICES), 240)
  assertEquals(baseLessonPrice(50, PRICES), 200)
  assertEquals(baseLessonPrice(15, PRICES), 0)
})

Deno.test('proRataPrice: minutes over 60 of the 60-min price', () => {
  assertEquals(proRataPrice(15, PRICES), 60)
  assertEquals(proRataPrice(75, PRICES), 300)
})

function reviewRow(items) {
  return { student: 'יובל חייט', lessons_60: 1, lessons_45: 0, lessons_30: 0, review_items: items }
}

Deno.test('computeRowAmount: unresolved items add nothing and are counted', () => {
  const row = reviewRow([{ id: 'a', minutes: 15, summary: 'x', auto: null }])
  assertEquals(computeRowAmount(row, PRICES, {}, '2026-10'), { amount: 240, extra: 0, unresolved: 1 })
})

Deno.test('computeRowAmount: applies stored answers per mode', () => {
  const items = [
    { id: 'a', minutes: 15, summary: 'x', auto: null },
    { id: 'b', minutes: 75, summary: 'y', auto: null },
    { id: 'c', minutes: 20, summary: 'z', auto: null },
    { id: 'd', minutes: 10, summary: 'w', auto: null },
  ]
  const resolutions = {
    [reviewKey('2026-10', 'יובל חייט', 'a')]: { mode: 'prorata' },
    [reviewKey('2026-10', 'יובל חייט', 'b')]: { mode: 'base' },
    [reviewKey('2026-10', 'יובל חייט', 'c')]: { mode: 'fixed', amount: 50 },
    [reviewKey('2026-10', 'יובל חייט', 'd')]: { mode: 'free' },
  }
  assertEquals(computeRowAmount(reviewRow(items), PRICES, resolutions, '2026-10'), { amount: 240 + 60 + 240 + 50, extra: 350, unresolved: 0 })
})

// Value: protects=a stored "fixed" answer with a missing or non-numeric amount adds 0 and the row total stays a number; fails_when=the "|| 0" guard in reviewItemAmount is dropped, so Number(undefined)/Number('abc') makes the row amount NaN; why_new=the fixed mode is only tested with a valid amount (50); seam=none
Deno.test('computeRowAmount: a fixed answer with a missing or non-numeric amount adds 0, not NaN', () => {
  const row = reviewRow([{ id: 'a', minutes: 15, summary: 'x', auto: null }, { id: 'b', minutes: 20, summary: 'y', auto: null }])
  const resolutions = {
    [reviewKey('2026-10', 'יובל חייט', 'a')]: { mode: 'fixed' },
    [reviewKey('2026-10', 'יובל חייט', 'b')]: { mode: 'fixed', amount: 'abc' },
  }
  assertEquals(computeRowAmount(row, PRICES, resolutions, '2026-10'), { amount: 240, extra: 0, unresolved: 0 })
})

Deno.test('computeRowAmount: rounds the final amount up to a whole shekel', () => {
  const row = { student: 'x', lessons_60: 4, lessons_45: 0, lessons_30: 0, review_items: [] }
  assertEquals(computeRowAmount(row, { '60': 200.6, '45': 0, '30': 0 }, {}, '2026-10').amount, 803)
  // Float noise (3 × 0.1 = 0.30000000000000004) must not bump an exact amount.
  assertEquals(computeRowAmount({ ...row, lessons_60: 3 }, { '60': 0.1, '45': 0, '30': 0 }, {}, '2026-10').amount, 1)
  assertEquals(computeRowAmount({ ...row, lessons_60: 4 }, { '60': 200, '45': 0, '30': 0 }, {}, '2026-10').amount, 800)
})

Deno.test('computeRowAmount: a make-up phrase auto-resolves; a stored answer still wins', () => {
  const row = reviewRow([{ id: 'a', minutes: 75, summary: 'x', auto: 'base' }])
  assertEquals(computeRowAmount(row, PRICES, {}, '2026-10').amount, 480)
  const stored = { [reviewKey('2026-10', 'יובל חייט', 'a')]: { mode: 'free' } }
  assertEquals(computeRowAmount(row, PRICES, stored, '2026-10').amount, 240)
})

Deno.test('computeRowAmount: answers do not leak into another month', () => {
  const row = reviewRow([{ id: 'a', minutes: 15, summary: 'x', auto: null }])
  const stored = { [reviewKey('2026-09', 'יובל חייט', 'a')]: { mode: 'prorata' } }
  assertEquals(computeRowAmount(row, PRICES, stored, '2026-10').unresolved, 1)
})

Deno.test('defaultReviewMode: "השלמה" defaults the extra minutes to free, else pro-rata', () => {
  assertEquals(defaultReviewMode({ summary: 'פיתוח קול - תוספת 15 דק השלמה', minutes: 75 }, PRICES), 'base')
  assertEquals(defaultReviewMode({ summary: 'השלמה', minutes: 15 }, PRICES), 'free')
  assertEquals(defaultReviewMode({ summary: 'תוספת', minutes: 15 }, PRICES), 'prorata')
})

// ── detailsFor ──────────────────────────────────────────────────────────────

Deno.test('detailsFor: merges details split across spellings, the row key winning', () => {
  const details = {
    'אלה עוז (9.5)': { full_name: 'אלה עוז', phone: '' },
    'אלה עוז (אמה נועה)': { phone: '050-1234567', full_name: 'ignored' },
  }
  const row = { student: 'אלה עוז (9.5)', aliases: ['אלה עוז (אמה נועה)'] }
  assertEquals(detailsFor(details, row), { phone: '050-1234567', full_name: 'אלה עוז' })
})

// ── conflicts, aliases and make-up hint ──────────────────────────────────────

// Value: protects=a row with contradicting spellings never borrows another student's phone; fails_when=detailsFor merges aliases regardless of name_conflicts; why_new=the merge test has no conflict; seam=none
Deno.test('detailsFor: a row with name conflicts uses only its own saved details', () => {
  const details = { 'ענבר 11.5 (אמא עינת)': { full_name: 'ענבר שמש' }, 'ענבר 3.2 (אמא רות)': { phone: '050-2222222', full_name: 'ענבר לוי' } }
  const row = { student: 'ענבר 11.5 (אמא עינת)', aliases: ['ענבר 3.2 (אמא רות)'], name_conflicts: ['full_name'] }
  assertEquals(detailsFor(details, row), { full_name: 'ענבר שמש' })
})

// Value: protects=links/adjustments/answers saved under an alias or an older parse are still found; fails_when=lookups use row.student only, so Prepare all mints a second link after a rename; why_new=invoiceRecord is new; seam=none
Deno.test('invoiceRecord: finds a record under the row key, an alias, or an older spelling; not across conflicts', () => {
  const links = { '2026-10:ענבר אמא': { link: 'https://pay/old', amount: 230 } }
  const row = { student: 'ענבר 11.5 (אמא עינת)', aliases: ['ענבר'] }
  assertEquals(invoiceRecord(links, '2026-10', row), { link: 'https://pay/old', amount: 230 })
  assertEquals(invoiceRecordName(links, '2026-10', row), 'ענבר אמא')
  assertEquals(invoiceRecord(links, '2026-11', row), null)
  assertEquals(invoiceRecord({ ...links, '2026-10:ענבר 11.5 (אמא עינת)': { link: 'https://pay/new', amount: 230 } }, '2026-10', row).link, 'https://pay/new')
  assertEquals(invoiceRecord(links, '2026-10', { ...row, name_conflicts: ['phone'] }), null)
})

// Value: protects=a review answer saved under the old row name still prices the item; fails_when=review answers are looked up by row.student only; why_new=answers were keyed by the parsed name before this change; seam=none
Deno.test('computeRowAmount: a review answer saved under an alias still applies', () => {
  const row = { student: 'יובל חייט', aliases: ['יובל'], lessons_60: 1, lessons_45: 0, lessons_30: 0, review_items: [{ id: 'a', minutes: 15, summary: 'x', auto: null }] }
  const stored = { [reviewKey('2026-10', 'יובל', 'a')]: { mode: 'prorata' } }
  assertEquals(computeRowAmount(row, PRICES, stored, '2026-10'), { amount: 300, extra: 60, unresolved: 0 })
})

// Value: protects=Settings make-up phrases drive the pre-selected answer; fails_when=defaultReviewMode ignores item.makeup; why_new=only the built-in hint was tested; seam=none
Deno.test('defaultReviewMode: an item flagged as a make-up by Settings pre-selects the standard lesson', () => {
  assertEquals(defaultReviewMode({ summary: 'פיתוח קול תוספת', minutes: 135, makeup: true }, PRICES), 'base')
  assertEquals(defaultReviewMode({ summary: 'פיתוח קול תוספת', minutes: 135, makeup: false }, PRICES), 'prorata')
})

// Value: protects=the parent's saved name is the payer, else the student's calendar name (never the raw saved key with notes); fails_when=the raw key is used as the payer, so the full-name prompt never fires; why_new=new helpers; seam=none
Deno.test('payerName / lessonStudentName: saved payer first, else the calendar name, never the raw key', () => {
  const row = { student: 'ענבר 11.5 (אמא עינת)' }
  assertEquals(lessonStudentName(row), 'ענבר')
  assertEquals(payerName({}, row), 'ענבר')
  assertEquals(payerName({ full_name: 'עינת שמש' }, row), 'עינת שמש')
})

// Value: protects=the lesson count on the invoice and in WhatsApp includes review items charged as a full standard lesson and nothing else; fails_when=pro-rata, fixed, free or unresolved items are counted, or base items are left out (the amount then covers more lessons than the message says); why_new=billedLessonCount is new; seam=none
Deno.test('billedLessonCount: regular lessons plus items charged as a standard lesson', () => {
  const items = ['a', 'b', 'c', 'd', 'e'].map(id => ({ id, minutes: 15, summary: 'x', auto: null }))
  const row = { student: 'דנה', lessons_60: 3, lessons_45: 0, lessons_30: 0, review_items: items }
  const resolutions = {
    [reviewKey('2026-10', 'דנה', 'a')]: { mode: 'base' },
    [reviewKey('2026-10', 'דנה', 'b')]: { mode: 'prorata' },
    [reviewKey('2026-10', 'דנה', 'c')]: { mode: 'fixed', amount: 100 },
    [reviewKey('2026-10', 'דנה', 'd')]: { mode: 'free' },
  }
  assertEquals(billedLessonCount(row, resolutions, '2026-10'), 4)
  assertEquals(billedLessonCount({ ...row, review_items: undefined }, {}, '2026-10'), 3)
})

Deno.test('effectiveStudentType: a granted discount wins for its month only', () => {
  const row = { student: 'Alice', student_type: 'non_regular' }
  const overrides = { '2026-03:Alice': 'regular' }
  assertEquals(effectiveStudentType(row, overrides, '2026-03'), 'regular')
  assertEquals(effectiveStudentType(row, overrides, '2026-04'), 'non_regular')
  assertEquals(effectiveStudentType(row, undefined, '2026-03'), 'non_regular')
})

// ── applyLessonOverride ──────────────────────────────────────────────────────

// Value: protects=the teacher's lesson count replaces the calendar's for the amount and the billed count, and the calendar's is kept for display/reset; fails_when=the override only changes the display, or bad input yields NaN amounts; why_new=new feature; seam=none
Deno.test('applyLessonOverride: replaces the counts, keeps the calendar ones, and the amount follows', () => {
  const row = { student: 'Alice', student_type: 'regular', lessons_60: 3, lessons_45: 1, lessons_30: 0 }
  assertEquals(applyLessonOverride(row, null), row)
  const edited = applyLessonOverride(row, { '60': 4, '45': '', '30': -2 })
  assertEquals([edited.lessons_60, edited.lessons_45, edited.lessons_30], [4, 0, 0])
  assertEquals(edited.calendar_lessons, { '60': 3, '45': 1, '30': 0 })
  assertEquals(billedLessonCount(edited, {}, '2026-08'), 4)
  assertEquals(computeRowAmount(edited, CONFIG.prices.regular, {}, '2026-08').amount, 4 * 260)
})

// ── students left out of a month ─────────────────────────────────────────

Deno.test('splitExcluded: a student left out of the month is found under any spelling, other months untouched', () => {
  const rows = [{ student: 'Dana (mom Rina)', aliases: ['Dana'] }, { student: 'Gil', aliases: [] }]
  const excluded = { '2026-03:Dana': true, '2026-04:Gil': true }
  const { kept, removed } = splitExcluded(rows, excluded, '2026-03')
  assertEquals(kept.map(r => r.student), ['Gil'])
  assertEquals(removed.map(r => r.student), ['Dana (mom Rina)'])
})

Deno.test('pricesBeforeReview: restores each rounded price to its earlier value', async () => {
  const { pricesBeforeReview } = await import('../src/lib/invoicePrices.js')
  const review = { changes: [{ path: ['default_prices', 'regular', '60'], from: 100.666, to: 100.67 }, { path: ['custom_prices', 'Dana', '45'], from: 95.005, to: 95.01 }], reviewed: false }
  const before = pricesBeforeReview(review, {
    default_prices: { regular: { 60: 100.67, 45: 95, 30: 80 } },
    custom_prices: { Dana: { 60: 200, 45: 95.01, 30: 100 }, Noa: { 60: 150, 45: 120, 30: 90 } },
  })
  assertEquals(before, {
    default_prices: { regular: { 60: 100.666, 45: 95, 30: 80 } },
    custom_prices: { Dana: { 60: 200, 45: 95.005, 30: 100 }, Noa: { 60: 150, 45: 120, 30: 90 } },
  })
})

Deno.test('addedPriceChanges: counts numeric-string prices but not cleared ones', async () => {
  const { addedPriceChanges } = await import('../src/lib/invoicePrices.js')
  const path = ['custom_prices', 'Dana', '60']
  const review = { changes: [{ path, from: 100.666, to: 100.67 }], reviewed: false }
  const zero = { changes: [{ path, from: 0.004, to: 0 }], reviewed: false }
  const withPrice = (price, price_review) => ({ custom_prices: { Dana: { 60: price } }, price_review })
  assertEquals(addedPriceChanges(withPrice(100.67, review), withPrice('100.67')).length, 0)
  assertEquals(addedPriceChanges(withPrice('100.67', review), withPrice(100.666)).length, 1)
  assertEquals(addedPriceChanges(withPrice('', zero), withPrice(0.004)).length, 0)
  assertEquals(addedPriceChanges(withPrice(null, zero), withPrice(0.004)).length, 0)
  assertEquals(addedPriceChanges(withPrice(0, zero), withPrice(0.004)).length, 1)
  assertEquals(addedPriceChanges(withPrice(100.67, { ...review, reviewed: true }), null).length, 0)
})
