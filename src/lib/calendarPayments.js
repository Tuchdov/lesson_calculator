export const DEFAULT_LESSON_KEYWORDS = ['פיתוח קול']
export const DEFAULT_PAID_CANCELLATION_PHRASES = ['ביטול בתשלום']
export const DEFAULT_CANCELLED_KEYWORDS = ['בוטל', 'מבוטל']
// Titles containing one of these mark a make-up add-on: a non-standard
// duration is charged as the standard lesson inside it, extra minutes free.
export const DEFAULT_MAKEUP_PHRASES = []
// Make-up phrases auto-price events of MAKEUP_AUTO_MIN to MAKEUP_AUTO_MAX - 1 minutes.
export const MAKEUP_AUTO_MIN = 30
export const MAKEUP_AUTO_MAX = 90
// A parent's name trails the student's in titles and saved keys
// ("ענבר אמא עינת", "אלה עוז ✨ אמא נועה") — everything from the marker on is
// dropped. A marker in first position is kept so the name is never emptied.
const PARENT_MARKERS = ['אמא', 'אבא']

/**
 * The UTC start and end of a month.
 * @param {string} monthStr Month key, "YYYY-MM".
 * @returns {{start: Date, end: Date}} Start of the month and start of the next
 *   one (exclusive).
 */
export function monthWindow(monthStr) {
  const [year, month] = monthStr.split('-').map(Number)
  const start = new Date(Date.UTC(year, month - 1, 1))
  const end = month === 12
    ? new Date(Date.UTC(year + 1, 0, 1))
    : new Date(Date.UTC(year, month, 1))
  return { start, end }
}

/**
 * A timed event's lesson length, allowing ±3 minutes around 30, 45 and 60.
 * @param {object} event A Google Calendar event.
 * @returns {number | null} 30, 45 or 60; null for any other length or an
 *   all-day event.
 */
export function lessonDurationMinutes(event) {
  const startRaw = event?.start?.dateTime
  const endRaw = event?.end?.dateTime
  if (!startRaw || !endRaw) return null

  const diffMin = Math.round((new Date(endRaw) - new Date(startRaw)) / 60000)
  if (diffMin === 30 || diffMin === 45 || diffMin === 60) return diffMin
  if (diffMin >= 27 && diffMin <= 33) return 30
  if (diffMin >= 42 && diffMin <= 48) return 45
  if (diffMin >= 57 && diffMin <= 63) return 60
  return null
}

/**
 * Detects a single calendar block that covers two back-to-back lessons booked
 * as one event (e.g. a 120-min block instead of two separate 60-min events).
 * Returns the half-duration (45 or 60) so the caller can count it twice, or
 * null if the event isn't a recognized double-length block.
 * @param {object} event A Google Calendar event.
 * @returns {number | null} 45 or 60 (the length of each half), or null.
 */
export function doubleLessonDurationMinutes(event) {
  const startRaw = event?.start?.dateTime
  const endRaw = event?.end?.dateTime
  if (!startRaw || !endRaw) return null

  const diffMin = Math.round((new Date(endRaw) - new Date(startRaw)) / 60000)
  if (diffMin >= 87 && diffMin <= 93) return 45
  if (diffMin >= 117 && diffMin <= 123) return 60
  return null
}

/**
 * Raw minutes of a timed event, or null for all-day / malformed events.
 * @param {object} event A Google Calendar event.
 * @returns {number | null} Length in whole minutes.
 */
export function eventMinutes(event) {
  const startRaw = event?.start?.dateTime
  const endRaw = event?.end?.dateTime
  if (!startRaw || !endRaw) return null
  return Math.round((new Date(endRaw) - new Date(startRaw)) / 60000)
}

/**
 * Longest keyword first, so "פיתוח קול מתקדם" wins over "פיתוח קול" when both
 * are configured and the name is cut around the right one.
 * @param {string} summary Event title.
 * @param {string[]} keywords Configured lesson keywords.
 * @returns {string | null} The keyword found, or null.
 */
function matchedLessonKeyword(summary, keywords) {
  if (!summary) return null
  const sorted = keywords.filter(k => typeof k === 'string' && k).sort((a, b) => b.length - a.length)
  return sorted.find(k => summary.includes(k)) ?? null
}

/**
 * Whether an event title is a lesson (contains a lesson keyword).
 * @param {string} summary Event title.
 * @param {string[]} [keywords] Lesson keywords; the built-in list by default.
 * @returns {boolean} Whether it is a lesson.
 */
export function isTargetLesson(summary, keywords = DEFAULT_LESSON_KEYWORDS) {
  return matchedLessonKeyword(summary, keywords) !== null
}

/**
 * Whether an event title marks a cancelled lesson (case-insensitive).
 * @param {string} summary Event title.
 * @param {string[]} [keywords] Cancellation keywords; the built-in list by
 *   default.
 * @returns {boolean} Whether it was cancelled.
 */
export function isCancelledLesson(summary, keywords = DEFAULT_CANCELLED_KEYWORDS) {
  if (!summary) return false
  const lower = summary.toLowerCase()
  return keywords.some(kw => lower.includes(kw.toLowerCase()))
}

/**
 * Whether an event title marks a cancellation that is still charged.
 * @param {string} summary Event title.
 * @param {string[]} [phrases] Paid-cancellation phrases; the built-in list by
 *   default.
 * @returns {boolean} Whether it is a paid cancellation.
 */
export function isPaidCancellation(summary, phrases = DEFAULT_PAID_CANCELLATION_PHRASES) {
  return Boolean(summary) && phrases.some(phrase => summary.includes(phrase))
}

/**
 * Keeps the first two words of the student's own name. Whole "(...)" groups are
 * notes ("(9.5)", "(אמא עינת)"), words with digits are dates, words with no
 * letters are decoration (✨), and a parent marker ends the name. A plain 1-2
 * digit number after the first word ("דנה 1") tells two students with the same
 * first name apart, so it stays part of the name.
 * @param {string} name A name as written in a title or saved key.
 * @returns {string} The student's own name, or `name` unchanged when nothing is
 *   left.
 */
export function normalizeStudentName(name) {
  const words = []
  for (const w of name.replace(/\([^)]*\)?/g, ' ').replace(/\)/g, ' ').split(/\s+/)) {
    if (!w) continue
    const isNumberTag = /^\d{1,2}$/.test(w) && words.length > 0
    if (isNumberTag || (/\p{L}/u.test(w) && !/\d/.test(w))) words.push(w)
  }
  const parentAt = words.findIndex((w, i) => i > 0 && PARENT_MARKERS.includes(w))
  const own = parentAt === -1 ? words : words.slice(0, parentAt)
  return own.slice(0, 2).join(' ') || name
}

// A month later than any calendar month, so a lookup without a month sees the
// merges that are still open.
const LATEST_MONTH = '9999-12'

/**
 * One saved merge entry as its list of month ranges. Each range bills the
 * name as `into` from month `from` (inclusive, none = always) until month
 * `until` (exclusive, none = still open). A plain string (saved before merges
 * had months) is one range with no bounds.
 * @param {string|{into: string, from?: string, until?: string}|Array<{into: string, from?: string, until?: string}>} [entry]
 *   One saved merge entry.
 * @returns {Array<{into: string, from?: string, until?: string}>} Its ranges.
 */
function mergeRanges(entry) {
  if (typeof entry === 'string') return entry ? [{ into: entry }] : []
  const list = Array.isArray(entry) ? entry : entry ? [entry] : []
  return list.filter(r => r?.into)
}

/**
 * Whether a merge range applies in a month.
 * @param {{from?: string, until?: string}} range One merge range.
 * @param {string} monthStr Month key, "YYYY-MM".
 * @returns {boolean} True when `monthStr` is inside the range.
 */
function rangeCovers(range, monthStr) {
  return (!range.from || range.from <= monthStr) && (!range.until || monthStr < range.until)
}

/**
 * Ends every range of one name that is open in `month`, so it stops applying
 * from that month; a range starting that month is dropped. Ranges before and
 * after the month are kept.
 * @param {Array<{into: string, from?: string, until?: string}>} ranges One name's ranges.
 * @param {string} month Month key, "YYYY-MM".
 * @returns {Array<{into: string, from?: string, until?: string}>} The ranges ended at `month`.
 */
function endRangesAt(ranges, month) {
  return ranges.flatMap(r => {
    if (!rangeCovers(r, month)) return [r]
    return r.from && r.from >= month ? [] : [{ ...r, until: month }]
  })
}

/**
 * Stores one name's ranges in the merges, oldest first; a name with no ranges
 * left is removed.
 * @param {Record<string, unknown>} merges The saved merges.
 * @param {string} name The merged name.
 * @param {Array<{into: string, from?: string, until?: string}>} ranges Its new ranges.
 * @returns {Record<string, unknown>} The new merges.
 */
function withRanges(merges, name, ranges) {
  const next = { ...merges }
  if (ranges.length) next[name] = [...ranges].sort((a, b) => (a.from ?? '').localeCompare(b.from ?? ''))
  else delete next[name]
  return next
}

/**
 * The student a saved merge entry points to in a month.
 * @param {unknown} [entry] One saved merge entry (see mergeRanges).
 * @param {string} [monthStr] Month key, "YYYY-MM"; omitted, the open merge applies.
 * @returns {string|null} The name it joins, or null when it doesn't apply.
 */
function mergeTargetIn(entry, monthStr = LATEST_MONTH) {
  return mergeRanges(entry).find(r => rangeCovers(r, monthStr))?.into ?? null
}

/**
 * The name a calendar name bills under once the teacher's merges (Settings
 * `student_merges`, merged name -> its month ranges) for the month are
 * followed, e.g. "דני" merged into "דניאל כהן". Looked up as written and
 * normalized; a loop stops at the first repeat.
 * @param {string} name A parsed student name.
 * @param {Record<string, unknown>} [merges] The saved merges (see mergeRanges).
 * @param {string} [monthStr] Month key, "YYYY-MM"; omitted, the open merges apply.
 * @returns {string} The name to bill under; `name` itself when it isn't merged.
 */
export function mergedStudentName(name, merges = {}, monthStr) {
  const seen = new Set()
  let current = name
  while (!seen.has(current)) {
    seen.add(current)
    const next = mergeTargetIn(merges?.[current], monthStr) ?? mergeTargetIn(merges?.[normalizeStudentName(current)], monthStr)
    if (!next) break
    current = next
  }
  return current
}

/**
 * Merges one student into another from `month` on; earlier months keep both
 * rows. Both are stored by their calendar name (normalizeStudentName), so the
 * target still finds its saved prices and details. Names already merged into
 * `from` keep pointing at it and follow it to `into` from `month` on. The new
 * merge stops at the first later month either student already has a merge of
 * its own, so months decided later keep billing as they did and the two
 * never point at each other.
 * @param {Record<string, unknown>} merges The saved merges (see mergeRanges).
 * @param {string} from The student (row key) to merge away.
 * @param {string} into The student (row key) that bills from now on.
 * @param {string} month Month key, "YYYY-MM", the merge takes effect.
 * @returns {Record<string, unknown>} The new merges; unchanged when both are
 *   the same student that month.
 */
export function addStudentMerge(merges = {}, from, into, month) {
  const source = normalizeStudentName(from)
  const target = mergedStudentName(normalizeStudentName(into), merges, month)
  if (source === target) return merges
  const sourceRanges = mergeRanges(merges?.[source])
  const until = [...sourceRanges, ...mergeRanges(merges?.[target])]
    .map(r => r.from).filter(f => f && f > month).sort()[0]
  const added = { into: target, from: month, ...(until ? { until } : {}) }
  return withRanges(merges ?? {}, source, [...endRangesAt(sourceRanges, month), added])
}

/**
 * Undoes a merge from `month` on: the name gets its own row again in that
 * month and later ones, while earlier months keep billing it merged. A merge
 * already set for a later month is kept.
 * @param {Record<string, unknown>} merges The saved merges (see mergeRanges).
 * @param {string} name The merged calendar name to separate.
 * @param {string} month Month key, "YYYY-MM", the name bills on its own from.
 * @returns {Record<string, unknown>} The new merges.
 */
export function removeStudentMerge(merges = {}, name, month) {
  const key = merges?.[name] !== undefined ? name : normalizeStudentName(name)
  if (merges?.[key] === undefined) return merges
  return withRanges(merges, key, endRangesAt(mergeRanges(merges[key]), month))
}

/**
 * Gives merges saved before they had months (plain strings, which applied to
 * every month) a start month, so they stop changing months billed before it.
 * @param {Record<string, unknown>} merges The saved merges.
 * @param {string} month Month key, "YYYY-MM", the old merges start from.
 * @returns {Record<string, unknown>} The merges with dated ranges; the same
 *   object when nothing needed converting.
 */
export function datedStudentMerges(merges, month) {
  const legacy = Object.entries(merges ?? {}).filter(([, entry]) => typeof entry === 'string')
  if (!legacy.length) return merges
  const next = { ...merges }
  for (const [name, into] of legacy) {
    if (into) next[name] = [{ into, from: month }]
    else delete next[name]
  }
  return next
}

/**
 * Saved data can be keyed by a fuller spelling than the calendar yields, e.g. a
 * CSV import stored "ענבר 11.5 (אמא עינת)" while titles give "ענבר". A saved
 * key matches when it normalizes to the parsed name (exact, not fuzzy). The
 * canonical key prefers one with a custom price, so pricing never misses;
 * `aliases` lists every matching key so details split across spellings (phone
 * under one, price under another) can still be merged.
 * @param {string} student The parsed calendar name.
 * @param {object} [customPrices] Saved prices by student.
 * @param {object} [customerDetails] Saved details by student.
 * @returns {{key: string, aliases: string[]}} The key the row is saved under
 *   and its other spellings.
 */
export function resolveSavedStudent(student, customPrices = {}, customerDetails = {}) {
  const matches = (record) => Object.keys(record ?? {})
    .filter(k => k === student || normalizeStudentName(k) === student)
    .sort((a, b) => (b === student) - (a === student) || a.localeCompare(b, 'he'))
  const priced = matches(customPrices)
  const detailed = matches(customerDetails)
  const key = priced[0] ?? detailed[0] ?? student
  const aliases = [...new Set([student, ...priced, ...detailed])].filter(a => a !== key)
  return { key, aliases }
}

// Spellings merged into one row are only safe when they don't contradict each
// other: price under one key and phone under another is one student, two
// different phones (or names, or prices) is probably two students who share a
// first name. Returns the conflicting fields; a non-empty result blocks sending.
// Values are compared in a normalized form, so "050-1234567" vs "0501234567",
// extra spaces in a name, or a flat price vs the same tiered price are not
// mistaken for two students.
const CONFLICT_FIELDS = {
  phone: v => String(v).replace(/\D/g, ''),
  full_name: v => String(v).trim().replace(/\s+/g, ' '),
}
/**
 * The fields on which the saved spellings of one row disagree (see
 * CONFLICT_FIELDS above).
 * @param {string[]} keys The spellings merged into one row.
 * @param {object} [customPrices] Saved prices by student.
 * @param {object} [customerDetails] Saved details by student.
 * @param {object} [defaults] Default prices per tier.
 * @returns {string[]} Conflicting fields: "phone", "full_name", "price".
 */
export function savedNameConflicts(keys, customPrices = {}, customerDetails = {}, defaults = {}) {
  const conflicts = []
  for (const [field, normalize] of Object.entries(CONFLICT_FIELDS)) {
    const values = new Set(keys.map(k => customerDetails?.[k]?.[field]).filter(v => v !== '' && v != null).map(normalize).filter(Boolean))
    if (values.size > 1) conflicts.push(field)
  }
  const prices = new Set(keys.map(k => billedPriceKey(k, customPrices, defaults)).filter(Boolean))
  if (prices.size > 1) conflicts.push('price')
  return conflicts
}

/**
 * A price entry only counts as custom when at least one price is filled in
 * (inputs hold strings like "230"; saved entries hold numbers). Parsed with
 * parseFloat, as Custom Prices does when it saves, so what the page accepts is
 * what gets billed.
 * @param {object} entry A saved price entry, flat or tiered.
 * @returns {boolean} Whether any price is filled in.
 */
export function hasSavedPrice(entry) {
  const filled = v => !isNaN(parseFloat(v))
  return Object.values(entry ?? {}).some(v => (v && typeof v === 'object') ? Object.values(v).some(filled) : filled(v))
}

/**
 * "YYYY-MM" for today, the key the calculator and Settings preview use.
 * @param {Date} [now] The date to use; today by default.
 * @returns {string} The month key.
 */
export function currentMonthKey(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

/**
 * What a saved key's custom price actually bills, per tier, via the same
 * resolvePriceTable the calculation uses (so a partial flat price that falls
 * back to the defaults compares as the defaults). Null when the key has no
 * price filled in.
 * @param {string} key Saved student key.
 * @param {object} customPrices Saved prices by student.
 * @param {object} defaults Default prices per tier.
 * @returns {string | null} A comparable fingerprint of both tiers.
 */
function billedPriceKey(key, customPrices, defaults) {
  if (!hasSavedPrice(customPrices?.[key])) return null
  const tier = regular => {
    const t = resolvePriceTable(key, regular, defaults?.regular ?? {}, defaults?.non_regular ?? {}, customPrices)
    return ['60', '45', '30'].map(d => Number(t?.[d]))
  }
  return JSON.stringify([tier(true), tier(false)])
}

/**
 * A calculated row was matched to saved students at Calculate time. It needs
 * recalculating (and sending waits) when, with the saved students as they are
 * now, its key, its other spellings or its conflicts would come out different,
 * e.g. a conflicting spelling added on Custom Prices since then.
 * @param {object} row A calculated row.
 * @param {object} [customPrices] Saved prices now.
 * @param {object} [customerDetails] Saved details now.
 * @param {object} [defaults] Default prices per tier.
 * @returns {boolean} Whether the row is stale.
 */
export function rowNeedsRecalc(row, customPrices = {}, customerDetails = {}, defaults = {}) {
  const now = resolveSavedStudent(normalizeStudentName(row.student), customPrices, customerDetails)
  if (now.key !== row.student) return true
  const same = (a, b) => [...a].sort().join('\u0000') === [...b].sort().join('\u0000')
  if (!same(now.aliases, row.aliases ?? [])) return true
  return !same(savedNameConflicts([now.key, ...now.aliases], customPrices, customerDetails, defaults), row.name_conflicts ?? [])
}

/**
 * Trims separators ("-", "|", ":") and extra spaces from both ends of a name
 * candidate.
 * @param {string} name Part of an event title.
 * @returns {string} The cleaned text.
 */
function cleanNameCandidate(name) {
  return name
    .replace(/^(?:\s*[-|:]\s*)+/, '')
    .replace(/(?:\s*[-|:]\s*)+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * The student name next to the lesson keyword: the text before it, else the
 * text after it.
 * @param {string} text Part of an event title.
 * @param {string[]} lessonKeywords Configured lesson keywords.
 * @returns {string | null} The normalized name, or null when there is none.
 */
function nameAroundLessonPhrase(text, lessonKeywords) {
  const keyword = matchedLessonKeyword(text, lessonKeywords)
  if (!keyword) return normalizeStudentName(text)

  const phraseIndex = text.indexOf(keyword)
  const prefix = cleanNameCandidate(text.slice(0, phraseIndex))
  if (prefix) return normalizeStudentName(prefix)

  const suffix = cleanNameCandidate(text.slice(phraseIndex + keyword.length))
  return suffix ? normalizeStudentName(suffix) : null
}

/**
 * Removes labels (e.g. paid-cancellation phrases) from a title so they are
 * never read as a name.
 * @param {string} summary Event title.
 * @param {string[]} ignoredPhrases Phrases to remove.
 * @returns {string} The cleaned title.
 */
function withoutIgnoredPhrases(summary, ignoredPhrases) {
  let cleaned = summary
  // Prefer the most specific label when configured phrases overlap.
  const phrases = [...ignoredPhrases].sort((a, b) => String(b).length - String(a).length)
  for (const phrase of phrases) {
    if (typeof phrase === 'string' && phrase) cleaned = cleaned.replaceAll(phrase, ' ')
  }
  return cleanNameCandidate(cleaned)
}

/**
 * The student a lesson title is about: the configured regex first, then the
 * part around a separator (" - ", " | ", ": "), then the text around the lesson
 * keyword.
 * @param {string} summary Event title.
 * @param {string | null} [regex] Settings regex whose first group is the name.
 * @param {string[]} [ignoredPhrases] Labels that are never part of a name.
 * @param {string[]} [lessonKeywords] Configured lesson keywords.
 * @returns {string | null} The normalized student name, or null.
 */
export function inferStudentName(summary, regex = null, ignoredPhrases = [], lessonKeywords = DEFAULT_LESSON_KEYWORDS) {
  if (!summary) return null
  const cleanedSummary = withoutIgnoredPhrases(summary, ignoredPhrases)
  if (!cleanedSummary) return null

  if (regex) {
    const match = cleanedSummary.match(new RegExp(regex))
    if (match) {
      const name = cleanNameCandidate(match[1] ?? '')
      const candidate = name && nameAroundLessonPhrase(name, lessonKeywords)
      if (candidate) return candidate
    }
  }

  for (const sep of [' - ', ' | ', ': ']) {
    if (!cleanedSummary.includes(sep)) continue
    for (const part of cleanedSummary.split(sep)) {
      const cleanedPart = cleanNameCandidate(part)
      const candidate = cleanedPart && nameAroundLessonPhrase(cleanedPart, lessonKeywords)
      if (candidate) return candidate
    }
  }

  const candidate = nameAroundLessonPhrase(cleanedSummary, lessonKeywords)
  if (candidate) return candidate

  return normalizeStudentName(cleanedSummary)
}

/**
 * Whether a student qualifies for the regular (discounted) price: 4+ lessons in
 * the month, or one in every 7-day stretch of it.
 * @param {Date[]} lessons Lesson start times (any window).
 * @param {Date} invoiceStart Start of the invoiced month.
 * @param {Date} invoiceEnd Start of the next month.
 * @returns {boolean} Whether the student is regular.
 */
export function isRegular(lessons, invoiceStart, invoiceEnd) {
  const inWindow = lessons.filter(dt => dt >= invoiceStart && dt < invoiceEnd)
  if (inWindow.length >= 4) return true

  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000
  let cursor = new Date(invoiceStart)
  while (cursor < invoiceEnd) {
    const intervalEnd = new Date(Math.min(cursor.getTime() + SEVEN_DAYS_MS, invoiceEnd.getTime()))
    if (!inWindow.some(dt => dt >= cursor && dt < intervalEnd)) return false
    cursor = intervalEnd
  }
  return true
}

/**
 * A student's per-lesson prices for a tier: their tiered custom price (missing
 * durations from the defaults, a missing tier from the other tier), else a
 * complete flat custom price, else the defaults.
 * @param {string} student Saved student key.
 * @param {boolean} regular Whether the regular (discounted) tier applies.
 * @param {object} regularPrices Default regular prices.
 * @param {object} nonRegularPrices Default full prices.
 * @param {object} [customPrices] Saved prices by student.
 * @returns {{'60': number, '45': number, '30': number}} Prices per duration.
 */
export function resolvePriceTable(student, regular, regularPrices, nonRegularPrices, customPrices) {
  const defaults = regular ? regularPrices : nonRegularPrices
  if (customPrices && student in customPrices) {
    const entry = customPrices[student]
    if (entry && typeof entry === 'object') {
      if ('regular' in entry || 'non_regular' in entry) {
        const tierKey = regular ? 'regular' : 'non_regular'
        const tierPrices = entry[tierKey]
        if (tierPrices && typeof tierPrices === 'object') return fillDurations(tierPrices, defaults)
        const fallbackKey = regular ? 'non_regular' : 'regular'
        const fallback = entry[fallbackKey]
        if (fallback && typeof fallback === 'object') return fillDurations(fallback, defaults)
      }
      if ('60' in entry && '45' in entry && '30' in entry) return entry
    }
  }
  return defaults
}

/**
 * Fills the durations a tier leaves out from the defaults.
 * @param {object} prices A tier of a custom price.
 * @param {object} defaults Default prices for the tier.
 * @returns {object} Prices for 60, 45 and 30 minutes.
 */
function fillDurations(prices, defaults) {
  return {
    '60': prices['60'] ?? defaults['60'],
    '45': prices['45'] ?? defaults['45'],
    '30': prices['30'] ?? defaults['30'],
  }
}

/**
 * Counts each student's lessons in the month from calendar events and prices
 * them. Events from the two months before only decide who is regular. Lessons
 * of a non-standard length become review items instead of counts.
 * @param {object[]} events Calendar events covering the month and the two
 *   before.
 * @param {object} config Prices, keywords, saved students and merges.
 * @param {string} monthStr Month key, "YYYY-MM".
 * @returns {{rows: object[], summary: object}} One row per student, and the
 *   month's totals.
 */
export function calculatePayments(events, config, monthStr) {
  const { start: monthStart, end: monthEnd } = monthWindow(monthStr)
  const lessonKeywords = config.lesson_keywords ?? DEFAULT_LESSON_KEYWORDS
  const cancelledKeywords = config.cancelled_keywords ?? DEFAULT_CANCELLED_KEYWORDS
  const paidCancellationPhrases = config.paid_cancellation_phrases ?? DEFAULT_PAID_CANCELLATION_PHRASES
  const makeupPhrases = config.makeup_phrases ?? DEFAULT_MAKEUP_PHRASES
  const nameRegex = config.student_name_regex ?? null
  const regularPrices = config.prices.regular
  const nonRegularPrices = config.prices.non_regular
  const customPrices = config.custom_prices ?? {}
  const customerDetails = config.customer_details ?? {}
  const merges = config.student_merges ?? {}

  const lessonDatetimes = {}
  const mergedNames = {}
  const stats = {}
  const reviewItems = {}
  const aliases = {}
  const forceRegular = new Set()
  const savedKeyCache = new Map()

  const canonicalStudent = (parsed) => {
    if (!savedKeyCache.has(parsed)) {
      const resolved = resolveSavedStudent(parsed, customPrices, customerDetails)
      savedKeyCache.set(parsed, resolved)
      aliases[resolved.key] = [...new Set([...(aliases[resolved.key] ?? []), ...resolved.aliases])]
    }
    return savedKeyCache.get(parsed).key
  }
  const ensureStats = (student) => {
    if (!stats[student]) stats[student] = { count_60: 0, count_45: 0, count_30: 0 }
  }

  for (const event of events) {
    const summary = event.summary ?? ''
    if (!isTargetLesson(summary, lessonKeywords)) continue

    const paidCancel = isPaidCancellation(summary, paidCancellationPhrases)
    if (!paidCancel && isCancelledLesson(summary, cancelledKeywords)) continue

    // Paid-cancellation labels describe the event; they are not student names.
    // Remove them before applying the configured name parser so titles may put
    // the label either before or after the actual student name.
    const calendarName = inferStudentName(summary, nameRegex, paidCancellationPhrases, lessonKeywords)
    const startRaw = event?.start?.dateTime
    if (!calendarName || !startRaw) continue
    // A name the teacher merged into another student bills as that student.
    const parsed = mergedStudentName(calendarName, merges, monthStr)
    const student = canonicalStudent(parsed)
    if (parsed !== calendarName) {
      if (!mergedNames[student]) mergedNames[student] = new Set()
      mergedNames[student].add(calendarName)
    }
    const duration = lessonDurationMinutes(event)
    const doubleDuration = duration ? null : doubleLessonDurationMinutes(event)
    const startDt = new Date(startRaw)
    const inMonth = startDt >= monthStart && startDt < monthEnd

    // Every lesson that happened counts as attendance for the regular tier,
    // including ones whose length needs review below.
    if (paidCancel) forceRegular.add(student)
    if (!lessonDatetimes[student]) lessonDatetimes[student] = []
    lessonDatetimes[student].push(startDt)

    // A duration outside the 30/45/60 tiers (e.g. "+15 min make-up") used to
    // be dropped silently, leaving a total that looked right but was too low.
    // It is surfaced for the teacher to price instead.
    if (!duration && !doubleDuration) {
      if (!inMonth) continue
      ensureStats(student)
      if (!reviewItems[student]) reviewItems[student] = []
      const minutes = eventMinutes(event)
      const makeup = makeupPhrases.some(p => p && summary.includes(p))
      reviewItems[student].push({
        id: event.id ?? startRaw,
        summary,
        start: startRaw,
        minutes,
        makeup,
        // "One standard lesson, extra free" only fits one lesson plus a short
        // add-on; a longer block or a sub-30-minute event still asks.
        auto: makeup && minutes >= MAKEUP_AUTO_MIN && minutes < MAKEUP_AUTO_MAX ? 'base' : null,
      })
      continue
    }

    if (!inMonth) continue

    ensureStats(student)
    if (duration === 60) stats[student].count_60++
    else if (duration === 45) stats[student].count_45++
    else if (duration === 30) stats[student].count_30++
    else if (doubleDuration === 60) stats[student].count_60 += 2
    else if (doubleDuration === 45) stats[student].count_45 += 2
  }

  const rows = []
  let totalAmount = 0

  for (const student of Object.keys(stats).sort()) {
    const s = stats[student]
    const regular = isRegular(lessonDatetimes[student] ?? [], monthStart, monthEnd)
    const priceTable = resolvePriceTable(
      student,
      regular || forceRegular.has(student),
      regularPrices,
      nonRegularPrices,
      customPrices,
    )

    // Excludes review items: their price depends on the teacher's answer,
    // which rowPricing.js applies on top of this.
    const amount = s.count_60 * Number(priceTable['60'])
      + s.count_45 * Number(priceTable['45'])
      + s.count_30 * Number(priceTable['30'])
    totalAmount += amount

    rows.push({
      student,
      aliases: aliases[student] ?? [],
      name_conflicts: savedNameConflicts([student, ...(aliases[student] ?? [])], customPrices, customerDetails, config.prices),
      student_type: (regular || forceRegular.has(student)) ? 'regular' : 'non_regular',
      lessons_60: s.count_60,
      lessons_45: s.count_45,
      lessons_30: s.count_30,
      amount_due: Math.round(amount * 100) / 100,
      review_items: reviewItems[student] ?? [],
      ...(mergedNames[student] ? { merged_names: [...mergedNames[student]] } : {}),
    })
  }

  return {
    rows,
    summary: {
      month: monthStr,
      students: rows.length,
      total_amount_due: Math.round(totalAmount * 100) / 100,
    },
  }
}
