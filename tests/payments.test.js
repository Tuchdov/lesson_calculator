import { assertEquals } from '@std/assert'
import {
  invoiceKey,
  normalizePhoneForGrow,
  hasFullName,
  isValidAmount,
  amountChanged,
  buildGrowDescription,
  invoiceTemplateFor,
  fitsInvoiceLimit,
  loadPaymentLinks,
  savePaymentLink,
  isLinkUsable,
  isEntryUsable,
  invoiceRecordNames,
  linkInputs,
  loadAmountOverrides,
  saveAmountOverride,
  loadLessonOverrides,
  saveLessonOverride,
  invoiceRecord,
  loadReviewResolutions,
  saveTierOverride,
  loadTierOverrides,
  saveReviewResolution,
  saveExcludedStudent,
  loadExcludedStudents,
  loadLegacyPaymentLinks,
  removeUnimportableLinks,
} from '../src/lib/payments.js'
import { sha256Hex } from '../src/lib/userSettings.js'

function makeStub() {
  const map = new Map()
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) }
}

// ── invoiceKey ──────────────────────────────────────────────────────────────

Deno.test('invoiceKey: combines month and student', () => {
  assertEquals(invoiceKey('2026-08', 'רחל כהן'), '2026-08:רחל כהן')
})

// ── normalizePhoneForGrow ────────────────────────────────────────────────────

Deno.test('normalizePhoneForGrow: strips dashes', () => {
  assertEquals(normalizePhoneForGrow('050-1234567'), '0501234567')
})

Deno.test('normalizePhoneForGrow: strips spaces', () => {
  assertEquals(normalizePhoneForGrow('050 123 4567'), '0501234567')
})

Deno.test('normalizePhoneForGrow: leaves an already-clean number untouched', () => {
  assertEquals(normalizePhoneForGrow('0501234567'), '0501234567')
})

Deno.test('normalizePhoneForGrow: does not prepend 972 (unlike formatPhoneForWhatsApp)', () => {
  assertEquals(normalizePhoneForGrow('050-1234567'), '0501234567')
})

Deno.test('normalizePhoneForGrow: null/undefined yields empty string', () => {
  assertEquals(normalizePhoneForGrow(null), '')
  assertEquals(normalizePhoneForGrow(undefined), '')
})

// ── hasFullName ──────────────────────────────────────────────────────────────

Deno.test('hasFullName: true for two words, each 2+ characters', () => {
  assertEquals(hasFullName('רחל כהן'), true)
  assertEquals(hasFullName('Dana Levy'), true)
})

Deno.test('hasFullName: false for a single word', () => {
  assertEquals(hasFullName('אחינועם'), false)
})

Deno.test('hasFullName: false when a word is a single character', () => {
  assertEquals(hasFullName('ר כהן'), false)
})

Deno.test('hasFullName: false for empty/null/undefined', () => {
  assertEquals(hasFullName(''), false)
  assertEquals(hasFullName(null), false)
  assertEquals(hasFullName(undefined), false)
})

Deno.test('hasFullName: true for three or more words', () => {
  assertEquals(hasFullName('רותם בן עצמון'), true)
})

// ── isValidAmount ────────────────────────────────────────────────────────────

Deno.test('isValidAmount: true for a positive finite number', () => {
  assertEquals(isValidAmount(487.5), true)
  assertEquals(isValidAmount(1), true)
})

Deno.test('isValidAmount: false for zero, negative, NaN, Infinity, non-numbers', () => {
  assertEquals(isValidAmount(0), false)
  assertEquals(isValidAmount(-50), false)
  assertEquals(isValidAmount(NaN), false)
  assertEquals(isValidAmount(Infinity), false)
  assertEquals(isValidAmount('487.5'), false)
  assertEquals(isValidAmount(null), false)
  assertEquals(isValidAmount(undefined), false)
})

// ── amountChanged ────────────────────────────────────────────────────────────

Deno.test('amountChanged: false when amounts are identical', () => {
  assertEquals(amountChanged(487.5, 487.5), false)
})

Deno.test('amountChanged: false when amounts differ only by floating-point drift', () => {
  assertEquals(amountChanged(0.1 + 0.2, 0.3), false)
})

Deno.test('amountChanged: true when amounts differ by a cent', () => {
  assertEquals(amountChanged(487.5, 487.51), true)
})

Deno.test('amountChanged: true when amounts differ substantially', () => {
  assertEquals(amountChanged(300, 450), true)
})

// ── buildGrowDescription ─────────────────────────────────────────────────────

Deno.test('buildGrowDescription: includes the student name', () => {
  const desc = buildGrowDescription('רחל כהן', '2026-08')
  assertEquals(desc.includes('רחל כהן'), true)
})

Deno.test('buildGrowDescription: includes the Hebrew month name', () => {
  const desc = buildGrowDescription('רחל כהן', '2026-08')
  assertEquals(desc.includes('אוגוסט'), true)
})

// ── invoiceTemplateFor ───────────────────────────────────────────────────────

Deno.test("invoiceTemplateFor: a student's own text wins over the default", () => {
  assertEquals(invoiceTemplateFor({ invoice_description: 'שלי {month}' }, 'ברירת מחדל {month}'), 'שלי {month}')
})

Deno.test('invoiceTemplateFor: falls back to the Settings default', () => {
  assertEquals(invoiceTemplateFor({ invoice_description: '   ' }, ' ברירת מחדל {month} '), 'ברירת מחדל {month}')
  assertEquals(invoiceTemplateFor({}, 'ברירת מחדל'), 'ברירת מחדל')
})

Deno.test('invoiceTemplateFor: empty when neither is set', () => {
  assertEquals(invoiceTemplateFor(undefined, undefined), '')
})

// ── fitsInvoiceLimit ─────────────────────────────────────────────────────────

Deno.test('fitsInvoiceLimit: a short template fits', () => {
  assertEquals(fitsInvoiceLimit('רחל כהן', 'שיעורים - {student} - {month}'), true)
})

Deno.test('fitsInvoiceLimit: checks the lesson count after substitution', () => {
  const template = 'a'.repeat(199) + '{lessons}'
  assertEquals(fitsInvoiceLimit('רחל כהן', template, 4), true)
  assertEquals(fitsInvoiceLimit('רחל כהן', template, 12), false)
})

Deno.test('fitsInvoiceLimit: checks the longest month name, not just one', () => {
  // "ספטמבר"/"אוקטובר"/"נובמבר" are 6–7 letters, "מאי" is 3: a template at the
  // limit in May overflows in October.
  const template = 'x'.repeat(197) + '{month}'
  assertEquals(buildGrowDescription('', '2026-05', template).length <= 200, true)
  assertEquals(fitsInvoiceLimit('', template), false)
})

// ── payment link store ───────────────────────────────────────────────────────

Deno.test('loadPaymentLinks: returns empty object when key absent', async () => {
  const stub = makeStub()
  const links = await loadPaymentLinks('user@example.com', stub)
  assertEquals(links, {})
})

Deno.test('savePaymentLink + loadPaymentLinks: round-trips one entry', async () => {
  const stub = makeStub()
  await savePaymentLink('user@example.com', '2099-08', 'רחל כהן', 'https://pay.grow.link/abc', 487.5, undefined, stub)
  const links = await loadPaymentLinks('user@example.com', stub)
  assertEquals(links, { '2099-08:רחל כהן': { link: 'https://pay.grow.link/abc', amount: 487.5 } })
})

Deno.test('savePaymentLink: writing a second link preserves the first (crash-safe batch writes)', async () => {
  const stub = makeStub()
  await savePaymentLink('user@example.com', '2099-08', 'Alice', 'https://pay.grow.link/a', 300, undefined, stub)
  await savePaymentLink('user@example.com', '2099-08', 'Bob', 'https://pay.grow.link/b', 450, undefined, stub)
  const links = await loadPaymentLinks('user@example.com', stub)
  assertEquals(Object.keys(links).length, 2)
  assertEquals(links['2099-08:Alice'].link, 'https://pay.grow.link/a')
  assertEquals(links['2099-08:Bob'].link, 'https://pay.grow.link/b')
})

Deno.test('savePaymentLink: same student, different months, do not collide', async () => {
  const stub = makeStub()
  await savePaymentLink('user@example.com', '2099-07', 'Alice', 'https://pay.grow.link/july', 300, undefined, stub)
  await savePaymentLink('user@example.com', '2099-08', 'Alice', 'https://pay.grow.link/aug', 450, undefined, stub)
  const links = await loadPaymentLinks('user@example.com', stub)
  assertEquals(links['2099-07:Alice'].amount, 300)
  assertEquals(links['2099-08:Alice'].amount, 450)
})

// Regression guard for a code-review finding: "Prepare all links" fires
// several savePaymentLink calls concurrently (PREPARE_CONCURRENCY = 6 in
// CalculatorPage.jsx). Without serializing writes to the same storage key,
// two concurrent read-modify-writes can interleave and one overwrites the
// other's entry — exactly the "lost link" failure the crash-safety design
// was meant to prevent, just moved from the crash boundary to the
// concurrency boundary.
Deno.test('savePaymentLink: concurrent writes to different students do not clobber each other', async () => {
  const stub = makeStub()
  const students = Array.from({ length: 10 }, (_, i) => `Student${i}`)
  await Promise.all(students.map((student, i) =>
    savePaymentLink('user@example.com', '2099-08', student, `https://pay.grow.link/${i}`, 100 + i, undefined, stub)
  ))
  const links = await loadPaymentLinks('user@example.com', stub)
  assertEquals(Object.keys(links).length, students.length)
  for (let i = 0; i < students.length; i++) {
    assertEquals(links[`2099-08:${students[i]}`], { link: `https://pay.grow.link/${i}`, amount: 100 + i })
  }
})

Deno.test('saveAmountOverride: concurrent writes to different students do not clobber each other', async () => {
  const stub = makeStub()
  const students = Array.from({ length: 10 }, (_, i) => `Student${i}`)
  await Promise.all(students.map((student, i) =>
    saveAmountOverride('user@example.com', '2026-08', student, 100 + i, stub)
  ))
  const overrides = await loadAmountOverrides('user@example.com', stub)
  assertEquals(Object.keys(overrides).length, students.length)
  for (let i = 0; i < students.length; i++) {
    assertEquals(overrides[`2026-08:${students[i]}`], 100 + i)
  }
})

Deno.test('loadPaymentLinks: returns empty object when stored JSON is corrupt', async () => {
  const stub = makeStub()
  const key = 'vocalCalc:paymentLinks:' + await sha256Hex('user@example.com')
  stub.setItem(key, '{ not valid json')
  const links = await loadPaymentLinks('user@example.com', stub)
  assertEquals(links, {})
})

Deno.test('invoiceRecord: returns the entry for a month:student key, or null', () => {
  const links = { '2026-08:Alice': { link: 'https://x', amount: 300 } }
  assertEquals(invoiceRecord(links, '2026-08', { student: 'Alice' }), { link: 'https://x', amount: 300 })
  assertEquals(invoiceRecord(links, '2026-08', { student: 'Bob' }), null)
  assertEquals(invoiceRecord(null, '2026-08', { student: 'Bob' }), null)
})

Deno.test('isLinkUsable: true when a link exists and the amount is unchanged', () => {
  const links = { '2026-08:Alice': { link: 'https://x', amount: 300 } }
  assertEquals(isLinkUsable(links, '2026-08', { student: 'Alice' }, 300), true)
})

Deno.test('isLinkUsable: false when the amount changed since the link was minted', () => {
  const links = { '2026-08:Alice': { link: 'https://x', amount: 300 } }
  assertEquals(isLinkUsable(links, '2026-08', { student: 'Alice' }, 350), false)
})

Deno.test('isLinkUsable: false when no link is stored for that invoice', () => {
  assertEquals(isLinkUsable({}, '2026-08', { student: 'Alice' }, 300), false)
})

// Value: protects=a link minted under an older spelling is reused instead of minting a second live link; fails_when=isLinkUsable looks up row.student only; why_new=isLinkUsable now takes a row; seam=none
Deno.test('isLinkUsable: finds a link saved under another spelling of the student', () => {
  const links = { '2026-08:ענבר אמא': { link: 'https://x', amount: 230 } }
  assertEquals(isLinkUsable(links, '2026-08', { student: 'ענבר 11.5 (אמא עינת)', aliases: ['ענבר'] }, 230), true)
})

// Value: protects=a conflicted row never reads or clears another student's record; fails_when=aliases are consulted before name_conflicts; why_new=the earlier conflict test only covered the older-parse scan; seam=none
Deno.test('invoiceRecordNames: a row with name conflicts owns only its own key', () => {
  const overrides = { '2026-10:ענבר 3.2 (אמא רות)': 999, '2026-10:ענבר 11.5 (אמא עינת)': 230 }
  const row = { student: 'ענבר 11.5 (אמא עינת)', aliases: ['ענבר', 'ענבר 3.2 (אמא רות)'], name_conflicts: ['phone'] }
  assertEquals(invoiceRecordNames(overrides, '2026-10', row), ['ענבר 11.5 (אמא עינת)'])
  assertEquals(invoiceRecord({ '2026-10:ענבר 3.2 (אמא רות)': 999 }, '2026-10', row), null)
})

// Value: protects=a reset clears the record under every spelling, so an older value can't reappear; fails_when=only the first matching name is returned; why_new=resets used a single found name; seam=none
Deno.test('invoiceRecordNames: lists every spelling a record is saved under, own key first', () => {
  const overrides = { '2026-10:ענבר אמא': 999, '2026-10:ענבר 11.5 (אמא עינת)': 400, '2026-11:ענבר': 1 }
  const row = { student: 'ענבר 11.5 (אמא עינת)', aliases: ['ענבר'] }
  assertEquals(invoiceRecordNames(overrides, '2026-10', row), ['ענבר 11.5 (אמא עינת)', 'ענבר אמא'])
})

// ── amount override store ────────────────────────────────────────────────────

Deno.test('loadAmountOverrides: returns empty object when key absent', async () => {
  const stub = makeStub()
  const overrides = await loadAmountOverrides('user@example.com', stub)
  assertEquals(overrides, {})
})

Deno.test('saveAmountOverride + loadAmountOverrides: round-trips one entry', async () => {
  const stub = makeStub()
  await saveAmountOverride('user@example.com', '2026-08', 'Alice', 350, stub)
  const overrides = await loadAmountOverrides('user@example.com', stub)
  assertEquals(overrides, { '2026-08:Alice': 350 })
})

Deno.test('saveAmountOverride: passing null clears the override', async () => {
  const stub = makeStub()
  await saveAmountOverride('user@example.com', '2026-08', 'Alice', 350, stub)
  await saveAmountOverride('user@example.com', '2026-08', 'Alice', null, stub)
  const overrides = await loadAmountOverrides('user@example.com', stub)
  assertEquals(overrides, {})
})

Deno.test('saveAmountOverride: an override does not carry into a different month', async () => {
  const stub = makeStub()
  await saveAmountOverride('user@example.com', '2026-03', 'Alice', 350, stub)
  const overrides = await loadAmountOverrides('user@example.com', stub)
  assertEquals(invoiceRecord(overrides, '2026-03', { student: 'Alice' }), 350)
  assertEquals(invoiceRecord(overrides, '2026-04', { student: 'Alice' }), null)
})

Deno.test('loadAmountOverrides: returns empty object when stored JSON is corrupt', async () => {
  const stub = makeStub()
  const key = 'vocalCalc:amountOverrides:' + await sha256Hex('user@example.com')
  stub.setItem(key, 'not json at all')
  const overrides = await loadAmountOverrides('user@example.com', stub)
  assertEquals(overrides, {})
})

Deno.test('invoiceRecord: returns null when the overrides object itself is null', () => {
  assertEquals(invoiceRecord(null, '2026-08', { student: 'Alice' }), null)
})

// ── custom invoice description ──────────────────────────────────────────────

Deno.test('buildGrowDescription: a template replaces the default wording on one line', () => {
  assertEquals(buildGrowDescription('רחל כהן', '2026-08', 'ייעוץ\n{student} {month}'), 'ייעוץ רחל כהן אוגוסט')
  assertEquals(buildGrowDescription('רחל כהן', '2026-08', ''), 'תשלום עבור שיעורי שירה - רחל כהן - אוגוסט')
})

// ── review resolution store ─────────────────────────────────────────────────

Deno.test('saveReviewResolution: round-trips and null clears', async () => {
  const storage = makeStub()
  await saveReviewResolution('t@example.com', '2026-10:A:evt1', { mode: 'fixed', amount: 50 }, storage)
  assertEquals(await loadReviewResolutions('t@example.com', storage), { '2026-10:A:evt1': { mode: 'fixed', amount: 50 } })
  await saveReviewResolution('t@example.com', '2026-10:A:evt1', null, storage)
  assertEquals(await loadReviewResolutions('t@example.com', storage), {})
})

// Value: protects=a student name with "$" sequences is inserted literally into the invoice text; fails_when=replaceAll goes back to a string replacement ("$'" splices the template); why_new=templates were tested with plain names only; seam=none
Deno.test("buildGrowDescription: a name containing $-patterns is inserted literally", () => {
  assertEquals(buildGrowDescription("Dan $' $& Co", '2026-08', 'Lessons - {student} - {month}'), "Lessons - Dan $' $& Co - אוגוסט")
})

// ── link fingerprints ───────────────────────────────────────────────────────

// Value: protects=a link minted with another payer, phone, profile or invoice text is not reused; fails_when=isLinkUsable compares the amount only; why_new=links now record their inputs; seam=none
Deno.test('isLinkUsable: a stored link goes stale when what it was minted with changes', () => {
  const base = { payerName: 'עינת שמש', phone: '050-1111111', lessonStudent: 'ענבר' }
  const minted = linkInputs(base)
  const links = { '2026-10:ענבר': { link: 'https://x', amount: 230, inputs: minted } }
  const row = { student: 'ענבר' }
  assertEquals(isLinkUsable(links, '2026-10', row, 230, linkInputs(base)), true)
  assertEquals(isLinkUsable(links, '2026-10', row, 230, linkInputs({ ...base, paymentProfile: 'extended' })), false)
  assertEquals(isLinkUsable(links, '2026-10', row, 230, linkInputs({ ...base, invoiceDescription: 'ייעוץ - {student}' })), false)
  assertEquals(isLinkUsable(links, '2026-10', row, 230, linkInputs({ ...base, payerName: 'רות כהן' })), false)
  assertEquals(isLinkUsable(links, '2026-10', row, 230, linkInputs({ ...base, phone: '0501111111' })), true)
})

// Value: protects=links saved before fingerprints stay usable for default students, not for students who now have a profile or invoice text; fails_when=legacy entries are always (or never) reused; why_new=fingerprints are new; seam=none
Deno.test('isLinkUsable: a link saved before fingerprints is reused only while the defaults apply', () => {
  const links = { '2026-10:ענבר': { link: 'https://x', amount: 230 } }
  const row = { student: 'ענבר' }
  const base = { payerName: 'ענבר', phone: '050-1111111', lessonStudent: 'ענבר' }
  assertEquals(isLinkUsable(links, '2026-10', row, 230, linkInputs({ ...base, paymentProfile: 'standard' })), true)
  assertEquals(isLinkUsable(links, '2026-10', row, 230, linkInputs({ ...base, paymentProfile: 'extended' })), false)
  // main minted it with the saved full name as payer, so a student who has one
  // keeps the link instead of getting a second live link for the same invoice.
  assertEquals(isLinkUsable(links, '2026-10', row, 230, linkInputs({ ...base, payerName: 'ענבר כהן' })), true)
  assertEquals(isLinkUsable(links, '2026-10', row, 230, linkInputs({ ...base, invoiceDescription: 'ייעוץ - {student}' })), false)
  assertEquals(isEntryUsable(links['2026-10:ענבר'], 230, linkInputs({ ...base, payerName: 'ענבר כהן' })), true)
  assertEquals(isEntryUsable(null, 230, linkInputs(base)), false)
})

// Value: protects=a saved fingerprint round-trips through the store; fails_when=savePaymentLink drops inputs; why_new=new field; seam=none
Deno.test('savePaymentLink: stores the inputs a link was minted with', async () => {
  const stub = makeStub()
  await savePaymentLink('user@example.com', '2026-10', 'ענבר', 'https://x', 230, '{"payer":"עינת שמש"}', stub)
  const links = await loadPaymentLinks('user@example.com', stub)
  assertEquals(links['2026-10:ענבר'], { link: 'https://x', amount: 230, inputs: '{"payer":"עינת שמש"}' })
})

// Value: protects=a student name that contains "{month}" shows up as typed in the invoice text instead of being replaced by the month; fails_when={student} and {month} are substituted in two passes on the same string; why_new=sequential replaceAll re-scanned the inserted name; seam=none
Deno.test('buildGrowDescription: tokens inside an inserted name are not substituted again', () => {
  assertEquals(buildGrowDescription('דנה {month}', '2026-08', 'שיעורים - {student} - {month}'), 'שיעורים - דנה {month} - אוגוסט')
})

Deno.test('linkInputs: refreshes old invoice links and tracks the count only when the invoice uses it', () => {
  const fields = { payerName: 'דנה לוי', invoiceDescription: '{lessons} שיעורים' }
  const current = linkInputs({ ...fields, numberOfLessons: 4 })
  assertEquals(current === linkInputs(fields), false)
  assertEquals(current === linkInputs({ ...fields, numberOfLessons: 5 }), false)
  assertEquals(linkInputs({ numberOfLessons: 4 }), linkInputs({ numberOfLessons: 5 }))
})

// Value: protects=the per-record name scan is cached per record object without going stale: repeated calls agree, a new record object (what every save produces) is rescanned, and months and suffixes do not share a cache entry; fails_when=the cache is keyed on the month or suffix alone or reused across record objects, so a just-saved link or answer is not found; why_new=invoiceRecordNames now caches its scan; seam=none
Deno.test('invoiceRecordNames: cached scan matches a fresh scan after the record changes', () => {
  const row = { student: 'ענבר' }
  const first = { '2026-10:ענבר 11.5 (אמא עינת)': { link: 'a' }, '2026-09:ענבר 9.5': { link: 'b' } }
  assertEquals(invoiceRecordNames(first, '2026-10', row), ['ענבר 11.5 (אמא עינת)'])
  assertEquals(invoiceRecordNames(first, '2026-10', row), ['ענבר 11.5 (אמא עינת)'])
  assertEquals(invoiceRecordNames(first, '2026-09', row), ['ענבר 9.5'])
  const second = { ...first, '2026-10:ענבר (9.5)': { link: 'c' } }
  assertEquals(invoiceRecordNames(second, '2026-10', row), ['ענבר 11.5 (אמא עינת)', 'ענבר (9.5)'])
  assertEquals(invoiceRecordNames(first, '2026-10', row), ['ענבר 11.5 (אמא עינת)'])
  const answers = { '2026-10:ענבר:e1': { mode: 'free' } }
  assertEquals(invoiceRecordNames(answers, '2026-10', row, ':e1'), ['ענבר'])
  assertEquals(invoiceRecordNames(answers, '2026-10', row, ':e2'), [])
})

// ── price tier override store ───────────────────────────────────────────────

Deno.test('saveTierOverride: a granted discount stays in its month and null clears it', async () => {
  const stub = makeStub()
  await saveTierOverride('user@example.com', '2026-03', 'Alice', 'regular', stub)
  const overrides = await loadTierOverrides('user@example.com', stub)
  assertEquals(invoiceRecord(overrides, '2026-03', { student: 'Alice' }), 'regular')
  assertEquals(invoiceRecord(overrides, '2026-04', { student: 'Alice' }), null)
  await saveTierOverride('user@example.com', '2026-03', 'Alice', null, stub)
  assertEquals(await loadTierOverrides('user@example.com', stub), {})
})

// ── lesson count override store ──────────────────────────────────────────────

// Value: protects=a manual lesson count is kept per invoice and can be cleared; fails_when=counts are saved without the month or null doesn't delete; why_new=new store; seam=none
Deno.test('saveLessonOverride + loadLessonOverrides: round-trips, stays in its month, null clears', async () => {
  const stub = makeStub()
  assertEquals(await loadLessonOverrides('user@example.com', stub), {})
  await saveLessonOverride('user@example.com', '2026-08', 'Alice', { '60': 5, '45': 0, '30': 0 }, stub)
  assertEquals(await loadLessonOverrides('user@example.com', stub), { '2026-08:Alice': { '60': 5, '45': 0, '30': 0 } })
  await saveLessonOverride('user@example.com', '2026-08', 'Alice', null, stub)
  assertEquals(await loadLessonOverrides('user@example.com', stub), {})
})

// ── excluded student store ──────────────────────────────────────────────────

Deno.test('saveExcludedStudent: stays in its month and false restores', async () => {
  const stub = makeStub()
  await saveExcludedStudent('user@example.com', '2026-03', 'Bob', true, stub)
  const excluded = await loadExcludedStudents('user@example.com', stub)
  assertEquals(invoiceRecord(excluded, '2026-03', { student: 'Bob' }), true)
  assertEquals(invoiceRecord(excluded, '2026-04', { student: 'Bob' }), null)
  await saveExcludedStudent('user@example.com', '2026-03', 'Bob', false, stub)
  assertEquals(await loadExcludedStudents('user@example.com', stub), {})
})

Deno.test('loadPaymentLinks removes old months and persists the pruning', async () => {
  const stub = makeStub()
  const now = new Date()
  const recent = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  await savePaymentLink('prune@example.com', '2000-01', 'Old', 'https://example.com/old', 1, undefined, stub)
  await savePaymentLink('prune@example.com', recent, 'Recent', 'https://example.com/new', 2, undefined, stub)
  const links = await loadPaymentLinks('prune@example.com', stub)
  assertEquals(Object.keys(links), [`${recent}:Recent`])
  const key = 'vocalCalc:paymentLinks:' + await sha256Hex('prune@example.com')
  assertEquals(JSON.parse(stub.getItem(key)), links)
})

// ── Per-month choices in the database ───────────────────────────────────────

Deno.test('choicesToMaps / mapsToChoices: round-trip every kind, review answers keyed by item', async () => {
  const { choicesToMaps, mapsToChoices } = await import('../src/lib/payments.js')
  const rows = [
    { month: '2026-11', kind: 'amount', key: 'Dana Levy', value: 321.5 },
    { month: '2026-11', kind: 'lesson', key: 'Dana Levy', value: { 60: 3, 45: 0, 30: 0 } },
    { month: '2026-10', kind: 'tier', key: 'Omer Paz', value: 'regular' },
    { month: '2026-11', kind: 'review', key: 'Dana Levy:e1', value: { mode: 'free' } },
    { month: '2026-11', kind: 'excluded', key: 'Gil', value: true },
  ]
  const maps = choicesToMaps(rows)
  assertEquals(maps.amount, { '2026-11:Dana Levy': 321.5 })
  assertEquals(maps.review, { '2026-11:Dana Levy:e1': { mode: 'free' } })
  assertEquals(mapsToChoices(maps).sort((a, b) => a.kind.localeCompare(b.kind)), [...rows].sort((a, b) => a.kind.localeCompare(b.kind)))
})

Deno.test('mapsToChoices: skips keys without a month and cleared entries', async () => {
  const { mapsToChoices } = await import('../src/lib/payments.js')
  assertEquals(mapsToChoices({ amount: { 'Dana Levy': 100, '2026-13:Dana': 1, '2026-11:Gil': null, '2026-11:Noa': 0 } }), [
    { month: '2026-11', kind: 'amount', key: 'Noa', value: 0 },
  ])
})

Deno.test('cacheChoices replaces this browser copy, which loadLocalChoices reads back', async () => {
  const { cacheChoices, loadLocalChoices, saveAmountOverride } = await import('../src/lib/payments.js')
  const stub = makeStub()
  await saveAmountOverride('user@example.com', '2026-01', 'Old', 50, stub)
  await cacheChoices('user@example.com', { amount: { '2026-11:Dana Levy': 300 }, excluded: { '2026-11:Gil': true } }, stub)
  const maps = await loadLocalChoices('user@example.com', stub)
  assertEquals(maps.amount, { '2026-11:Dana Levy': 300 })
  assertEquals(maps.excluded, { '2026-11:Gil': true })
  assertEquals(maps.review, {})
})

Deno.test('saveChoice: sends to the server when synced, else queues it, and saves the local store', async () => {
  const { saveChoice, loadPending, loadReviewResolutions, loadExcludedStudents } = await import('../src/lib/payments.js')
  const stub = makeStub()
  const sent = []
  await saveChoice('user@example.com', { kind: 'review', month: '2026-11', key: 'Dana:e1', value: { mode: 'free' } }, async row => { sent.push(row) }, stub)
  assertEquals(sent, [{ month: '2026-11', kind: 'review', key: 'Dana:e1', value: { mode: 'free' } }])
  assertEquals(await loadReviewResolutions('user@example.com', stub), { '2026-11:Dana:e1': { mode: 'free' } })
  assertEquals((await loadPending('user@example.com', stub)).choices, [])

  // Offline: queued, and bringing a student back is a clear, not `false`.
  await saveChoice('user@example.com', { kind: 'excluded', month: '2026-11', key: 'Gil', value: false }, null, stub)
  assertEquals((await loadPending('user@example.com', stub)).choices, [{ month: '2026-11', kind: 'excluded', key: 'Gil', value: null }])
  assertEquals(await loadExcludedStudents('user@example.com', stub), {})
})

Deno.test('a failed server save leaves the local store unchanged', async () => {
  const { saveChoice, loadAmountOverrides } = await import('../src/lib/payments.js')
  const stub = makeStub()
  const refused = saveChoice('user@example.com', { kind: 'amount', month: '2026-11', key: 'Dana', value: 100 }, async () => { throw new Error('refused') }, stub)
  await refused.then(() => { throw new Error('should fail') }, err => assertEquals(err.message, 'refused'))
  assertEquals(await loadAmountOverrides('user@example.com', stub), {})
})

Deno.test('outbox: offline settings keep the version they were based on; clearing leaves newer entries', async () => {
  const { rememberSettingsVersion, queuePendingSettings, queuePendingChoice, loadPending, clearPending } = await import('../src/lib/payments.js')
  const stub = makeStub()
  await rememberSettingsVersion('user@example.com', 3, stub)
  await queuePendingSettings('user@example.com', { default_message: 'a' }, stub)
  await rememberSettingsVersion('user@example.com', 7, stub)
  await queuePendingSettings('user@example.com', { default_message: 'b' }, stub)
  await queuePendingChoice('user@example.com', { month: '2026-11', kind: 'amount', key: 'Dana', value: 1 }, stub)
  const sent = await loadPending('user@example.com', stub)
  assertEquals(sent.settings, { doc: { default_message: 'b' }, baseVersion: 3 })

  await queuePendingChoice('user@example.com', { month: '2026-11', kind: 'amount', key: 'Dana', value: 2 }, stub)
  await clearPending('user@example.com', sent, stub)
  assertEquals(await loadPending('user@example.com', stub), { settings: null, choices: [{ month: '2026-11', kind: 'amount', key: 'Dana', value: 2 }] })
})

Deno.test('offline settings without a remembered version are based on the empty account', async () => {
  const { queuePendingSettings, rememberSettingsVersion, loadPending } = await import('../src/lib/payments.js')
  const stub = makeStub()
  await queuePendingSettings('user@example.com', { default_message: 'offline' }, stub)
  assertEquals((await loadPending('user@example.com', stub)).settings.baseVersion, 0)
  await rememberSettingsVersion('user@example.com', 4, stub)
  await queuePendingSettings('user@example.com', { default_message: 'edited again' }, stub)
  assertEquals((await loadPending('user@example.com', stub)).settings.baseVersion, 0)
})

Deno.test('saveChoice returns a committed server choice when the cache is full or blocked', async () => {
  const { saveChoice, loadAmountOverrides } = await import('../src/lib/payments.js')
  for (const blocked of [false, true]) {
    const stub = makeStub()
    await saveAmountOverride('user@example.com', '2026-11', 'Dana', 20, stub)
    await saveAmountOverride('user@example.com', '2026-11', 'Noa', 30, stub)
    const storage = {
      getItem: key => { if (blocked) throw new Error('blocked'); return stub.getItem(key) },
      setItem: () => { throw new Error('quota') },
    }
    const sent = []
    const choice = { kind: 'amount', month: '2026-11', key: 'Dana', value: 100 }
    const saved = await saveChoice('user@example.com', choice, async row => { sent.push(row) }, storage)
    assertEquals(saved['2026-11:Dana'], 100)
    if (!blocked) assertEquals(saved['2026-11:Noa'], 30)
    assertEquals(sent, [choice])
    const cleared = await saveChoice('user@example.com', { ...choice, value: null }, async () => {}, storage)
    assertEquals(Object.hasOwn(cleared, '2026-11:Dana'), false)
    assertEquals((await loadAmountOverrides('user@example.com', stub))['2026-11:Dana'], 20)
    // Offline writes still fail when neither the outbox nor cache can persist.
    await saveChoice('user@example.com', choice, null, storage).then(
      () => { throw new Error('should fail offline') },
      err => assertEquals(err.message, blocked ? 'blocked' : 'quota'),
    )
  }
})

Deno.test('removeUnimportableLinks: removes corrupt entries by value and keeps changed ones', async () => {
  const stub = makeStub()
  const corrupt = { link: ['not', 'a', 'url'], amount: {} }
  await savePaymentLink('user@example.com', '2099-08', 'Alice', 'https://pay.grow.link/a', 300, undefined, stub)
  const key = 'vocalCalc:paymentLinks:' + await sha256Hex('user@example.com')
  const all = JSON.parse(stub.getItem(key))
  stub.setItem(key, JSON.stringify({ ...all, '2099-07:Bob': corrupt, '2099-06:Bob': { link: 'http://old', amount: 1 } }))
  await removeUnimportableLinks('user@example.com', { '2099-07:Bob': JSON.parse(JSON.stringify(corrupt)), '2099-06:Bob': { link: 'http://old', amount: 2 } }, stub)
  assertEquals(Object.keys(await loadLegacyPaymentLinks('user@example.com', stub)).sort(), ['2099-06:Bob', '2099-08:Alice'])
})
