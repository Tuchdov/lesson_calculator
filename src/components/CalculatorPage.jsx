import { unitAgorot, pricesBeforeReview } from '../lib/invoicePrices.js'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useBilling } from '../hooks/useBilling.js'
import { EditableTable } from './EditableTable.jsx'
import { resolveRowPrices, effectiveStudentType, computeRowAmount, reviewResolution, detailsFor, billedLessonCount, payerName, lessonStudentName, applyLessonOverride, splitExcluded } from '../lib/rowPricing.js'
import { safeBillingCsvBytes, safeTotalsCsvBytes, downloadBlob } from '../lib/csvExport.js'
import { invoiceRecord, invoiceRecordNames, invoiceKey, isValidAmount, hasFullName, linkInputs, invoiceTemplateFor } from '../lib/payments.js'
import { billingStatus, formatMoney, normalizeAlias } from '../lib/billing.js'
import { sha256Hex } from '../lib/userSettings.js'
import { billingRequest, paymentInput } from '../lib/billingClient.js'
import { rowNeedsRecalc, DEFAULT_LESSON_KEYWORDS, DEFAULT_CANCELLED_KEYWORDS, DEFAULT_PAID_CANCELLATION_PHRASES, DEFAULT_MAKEUP_PHRASES } from '../lib/calendarPayments.js'
import { requestAlternativeLink, requestPaymentLinks } from '../lib/paymentLinkClient.js'
import { ALTERNATIVE_KEY_PREFIX, ALTERNATIVE_LINKS_SAVED, loadAlternativeLinks, saveAlternativeLink } from '../lib/alternativeLinks.js'
import { COPY } from '../lib/copy.js'
import styles from './CalculatorPage.module.css'
import { ImportWarning } from './ImportWarning.jsx'

// The server takes at most 40 links per request (durablePaymentService.js).
const PREPARE_BATCH = 40
// Settings applied at Calculate time; changing one later makes the table stale.
// Compared as calculatePayments applies them, so saving a list that still
// equals its default (null before, the default array after) is no change.
const STALE_DEFAULTS = {
  lesson_keywords: DEFAULT_LESSON_KEYWORDS,
  cancelled_keywords: DEFAULT_CANCELLED_KEYWORDS,
  paid_cancellation_phrases: DEFAULT_PAID_CANCELLATION_PHRASES,
  makeup_phrases: DEFAULT_MAKEUP_PHRASES,
  student_name_regex: null,
  calendar_id: 'primary',
  student_merges: {},
}
/**
 * A Calculate-time setting as it applies, for comparison (see STALE_DEFAULTS
 * above).
 * @param {object} c A config.
 * @param {string} k Setting name.
 * @returns {string} Its JSON.
 */
const effectiveSetting = (c, k) => JSON.stringify(c?.[k] ?? STALE_DEFAULTS[k])

/**
 * Shekels to agorot for amounts the calculator computed (already rounded).
 * @param {number} amount Shekels.
 * @returns {number} Agorot.
 */
const agorot = amount => Math.round(amount * 100)

/**
 * Marks rows whose amount isn't final yet, so a low total doesn't look settled.
 * @param {object} row The student row; name conflicts and edited lesson counts are flagged.
 * @param {number} unresolved How many review items are still open.
 * @param {boolean} adjusted Whether the amount was manually overridden.
 * @param {boolean} discounted Whether the student was moved to the discounted price for the month.
 * @returns {string} Status labels joined by "; ", or '' when the row is settled.
 */
function csvStatus(row, unresolved, adjusted, discounted) {
  const parts = []
  if (row.name_conflicts?.length) parts.push('name conflict')
  if (unresolved > 0) parts.push('needs review')
  if (row.calendar_lessons) parts.push('lessons edited')
  if (adjusted) parts.push('adjusted')
  if (discounted) parts.push('discount granted')
  return parts.join('; ')
}

/**
 * Bill this month: a three-step header (count lessons, review and save, send
 * links), month picker, Calculate, Save month, prepare-all, CSV export and the editable invoice table with each student's saved balance.
 * Lesson-count overrides are applied to the calendar's rows before anything is
 * priced; the billing ledger (useBilling) holds the issued invoices, payments
 * and payment links.
 * @param {object} props Calendar state, pricing/override stores, and their change callbacks.
 * @returns {import('react').ReactNode} The calculator page.
 */
export function CalculatorPage({ userEmail, getAccessToken, config, calendar, month, onMonthChange, customPrices, onCustomPriceChange, customerDetails, onCustomerDetailChange, defaultMessage, defaultInvoiceDescription, previewImage, amountOverrides, onAmountOverrideChange, lessonOverrides, onLessonOverrideChange, excludedStudents, onExcludedStudentChange, tierOverrides, onTierOverrideChange, reviewResolutions, onReviewResolutionChange, preparing, onPreparingChange, prepareStatus, onPrepareStatusChange, onMergeStudents, onUnmergeStudent, choiceConflicts = [], priceReview, onAcknowledgePrices }) {
  const { rows: calendarRows, summary, loading, error, calculate, calculatedWith } = calendar
  // The calendar's students, less the ones left out of this month. Lesson
  // counts the teacher changed for this month replace the calendar's before
  // anything is priced, so every amount, count and CSV line agrees.
  const calcMonth = summary?.month
  const { rows, removedRows } = useMemo(() => {
    if (!calendarRows) return { rows: calendarRows, removedRows: [] }
    const { kept, removed } = splitExcluded(calendarRows, excludedStudents, calcMonth)
    return {
      rows: kept.map(row => applyLessonOverride(row, invoiceRecord(lessonOverrides, calcMonth, row))),
      removedRows: removed,
    }
  }, [calendarRows, excludedStudents, lessonOverrides, calcMonth])
  const shownMonth = summary?.month ?? month
  const billing = useBilling(getAccessToken, userEmail, shownMonth)
  const [actionError, setActionError] = useState(null)
  const [saving, setSaving] = useState(false)
  const invoiceRun = useRef(null)
  // Entered Grow links saved in this browser (alternativeLinks.js), tagged
  // with the account they were loaded for. Reloaded after every save, here or
  // in another tab, so a save that finishes after leaving and reopening the
  // calculator shows here. A reload keeps the newer of each link, so one kept
  // only in memory (storage blocked) or saved while loading isn't lost.
  const [alternativeLinks, setAlternativeLinks] = useState({ owner: null, links: {} })
  useEffect(() => {
    if (!userEmail) return
    let active = true
    const load = () => loadAlternativeLinks(userEmail).then(links => {
      if (!active) return
      setAlternativeLinks(previous => {
        // A malformed stored entry (null, say) is dropped rather than kept.
        const merged = Object.fromEntries(Object.entries(links).filter(([, entry]) => entry?.link))
        if (previous.owner === userEmail) {
          for (const [key, entry] of Object.entries(previous.links)) {
            if (!(merged[key]?.savedAt >= entry.savedAt)) merged[key] = entry
          }
        }
        return { owner: userEmail, links: merged }
      })
    })
    const onSaved = event => { if (event.detail?.owner === userEmail) load() }
    const onStorage = event => { if (event.key?.startsWith(ALTERNATIVE_KEY_PREFIX)) load() }
    load()
    window.addEventListener(ALTERNATIVE_LINKS_SAVED, onSaved)
    window.addEventListener('storage', onStorage)
    return () => {
      active = false
      window.removeEventListener(ALTERNATIVE_LINKS_SAVED, onSaved)
      window.removeEventListener('storage', onStorage)
    }
  }, [userEmail])
  // Link progress is owned by App so leaving the page mid-run keeps it
  // visible. It is keyed by month too, so an error from one month never shows
  // on another's table.
  const setRowStatus = (student, status) => onPrepareStatusChange?.(prev => ({ ...prev, [invoiceKey(shownMonth, student)]: status }))

  const handleRun = () => { setActionError(null); calculate(month) }

  // Left out of this month only: everything saved for the student stays.
  const handleRemoveRow = row => onExcludedStudentChange?.(shownMonth, row.student, true)
  // Cleared under every spelling, so an older one can't keep it hidden.
  // A failed save leaves the student removed, so the chip stays for a retry.
  const [restoreError, setRestoreError] = useState(null)
  const handleRestoreRow = async row => {
    setRestoreError(null)
    try {
      for (const name of new Set([row.student, ...invoiceRecordNames(excludedStudents, shownMonth, row)])) {
        await onExcludedStudentChange?.(shownMonth, name, false)
      }
    } catch (err) {
      setRestoreError(`Couldn't add ${row.student} back: ${err.message || 'failed to save'}. Try again.`)
    }
  }

  // A manual amount override is the teacher's final number for the invoice,
  // so it also settles any review items on that row. Memoized: the page
  // re-renders on every Prepare-all status update, and each row scans the
  // saved prices, answers and overrides.
  const priced = useMemo(() => (rows ?? []).map(row => {
    const studentType = effectiveStudentType(row, tierOverrides, summary?.month)
    const prices = resolveRowPrices(row.student, studentType === 'regular', config, customPrices?.[row.student])
    const { amount, unresolved } = computeRowAmount(row, prices, reviewResolutions, summary?.month)
    const override = invoiceRecord(amountOverrides, summary?.month, row)
    return { row, studentType, prices, override, ...(override != null ? { amount: override, unresolved: 0 } : { amount, unresolved }) }
  }), [rows, config, customPrices, reviewResolutions, amountOverrides, tierOverrides, summary?.month])
  const pricedByStudent = useMemo(() => new Map(priced.map(p => [p.row.student, p])), [priced])
  const liveTotal = Math.round(priced.reduce((sum, b) => sum + b.amount, 0) * 100) / 100
  const needsReview = priced.filter(b => b.unresolved > 0).length
  const nameConflicts = (rows ?? []).some(r => r.name_conflicts?.length)
  // Names are matched to saved students at Calculate time; a saved spelling or
  // a conflicting detail added since then can change the row or its safety check.
  const namesStale = useMemo(
    () => rows?.some(r => rowNeedsRecalc(r, customPrices, customerDetails, config?.prices)) ?? false,
    [rows, customPrices, customerDetails, config?.prices],
  )
  // Settings that decide which events count, and how, were applied at
  // Calculate time too.
  const settingsStale = !!calculatedWith && Object.keys(STALE_DEFAULTS).some(k => effectiveSetting(calculatedWith, k) !== effectiveSetting(config, k))
  const stale = !!rows && (namesStale || settingsStale)

  const findStudent = name => billing.data?.students.find(s => s.aliases.includes(normalizeAlias(name)))

  // A merge also tells billing the merged name belongs to the student it now
  // bills as, so its saved invoices and payments follow. Money already saved
  // under the merged name is never moved silently: the teacher decides.
  const [mergeNotice, setMergeNotice] = useState(null)
  const handleMergeStudents = async (from, into) => {
    await onMergeStudents?.(from, into)
    setMergeNotice(null)
    const target = findStudent(into)
    const source = findStudent(from)
    if (!billing.data || !target || source?.id === target.id) return
    if (source) {
      setMergeNotice({ text: `${from} has its own saved billing (₪${formatMoney(source.remainingAgorot)} still owed). Review ${from} and ${into} separately in Payments. The merge applies to future lesson calculations.` })
      return
    }
    try {
      await billing.action('addAlias', { studentId: target.id, alias: from })
    } catch (err) {
      setActionError(`Merged, but billing couldn't link ${from} to ${into}: ${err.message}`)
    }
  }

  // Billing links a name for every month, so undoing a merge offers to unlink
  // it too; the teacher decides, since the link may predate the merge.
  const handleUnmergeStudent = async (name) => {
    await onUnmergeStudent?.(name)
    setMergeNotice(null)
    const linked = findStudent(name)
    const alias = normalizeAlias(name)
    if (!linked || linked.aliases.length < 2 || normalizeAlias(linked.name) === alias) return
    setMergeNotice({ text: `${name} is still linked to ${linked.name}'s billing, so its charges and payments go to ${linked.name}.`, unlink: { studentId: linked.id, alias: name } })
  }

  const handleUnlinkAlias = async ({ studentId, alias }) => {
    try {
      await billing.action('removeAlias', { studentId, alias })
      setMergeNotice(null)
    } catch (err) {
      setActionError(`Couldn't unlink ${alias} from billing: ${err.message}`)
    }
  }
  const rowAmount = row => row.billing_only ? (row.billingStudent?.currentAgorot ?? 0) / 100 : pricedByStudent.get(row.student)?.amount ?? 0

  // Students with a saved balance but no lessons this month still show, so
  // earlier debt can be collected — unless the teacher removed them from this
  // month, which keeps them out of the table (their balance stays saved).
  const tableRows = (rows ?? []).map(row => ({ ...row, billingStudent: findStudent(row.student) }))
  const removedIds = new Set(removedRows.map(row => findStudent(row.student)?.id).filter(Boolean))
  const removed = [...removedRows]
  const shownStudents = new Set(tableRows.map(row => row.billingStudent?.id))
  const excludedNames = new Set(Object.keys(excludedStudents ?? {}).filter(key => key.startsWith(`${shownMonth}:`) && excludedStudents[key])
    .map(key => normalizeAlias(key.slice(8))))
  for (const student of billing.data?.students ?? []) {
    if (shownStudents.has(student.id) || removedIds.has(student.id)) continue
    if (!(student.remainingAgorot || student.currentVersion || student.pending.length || student.hold || student.request)) continue
    const row = { student: student.name, aliases: student.aliases, student_type: 'non_regular', lessons_60: 0, lessons_45: 0, lessons_30: 0, billing_only: true, billingStudent: student }
    if ([student.name, ...student.aliases].some(name => excludedNames.has(normalizeAlias(name)))) removed.push(row)
    else tableRows.push(row)
  }
  const saved = row => {
    const student = row.billingStudent
    return !!student && (student.currentVersion !== null ? student.currentAgorot === agorot(rowAmount(row)) : row.billing_only)
  }
  const aliasesConflict = tableRows.some((row, index) => row.billingStudent && tableRows.some((other, j) => j !== index && row.billingStudent.id === other.billingStudent?.id))
  const priceReviewNeeded = priceReview && !priceReview.reviewed
  const choicesNeedReview = choiceConflicts.some(conflict => conflict.month === shownMonth)
  const canCollect = row => !priceReviewNeeded && !choicesNeedReview && !aliasesConflict && !stale && saved(row) && billing.data?.mode === 'live' && !billing.data.recovery && !billing.loading && !billing.error && !billing.importUnconfirmed && !row.billingStudent.hold && !row.billingStudent.pending.length && row.billingStudent.remainingAgorot > 0

  /**
   * Everything besides the amount that shapes a row's link, as sent to the
   * ledger (billingClient.js paymentInput), plus its linkInputs() fingerprint.
   * @param {object} row A table row.
   * @param {object} details The student's saved details.
   * @returns {object} The link fields and `inputs`.
   */
  const rowLink = (row, details) => {
    const studentName = payerName(details, row)
    const lessonStudent = lessonStudentName(row)
    const invoiceDescription = invoiceTemplateFor(details, defaultInvoiceDescription)
    const numberOfLessons = row.billing_only ? undefined : billedLessonCount(row, reviewResolutions, shownMonth)
    const inputs = linkInputs({ payerName: studentName, phone: details.phone, lessonStudent, paymentProfile: details.payment_profile, invoiceDescription, numberOfLessons })
    return { studentName, phone: details.phone, lessonStudent, paymentProfile: details.payment_profile, invoiceDescription, numberOfLessons, previewImage, inputs }
  }

  const prepare = async (student, link) => {
    setActionError(null)
    try {
      const input = await paymentInput(userEmail, student, shownMonth, link)
      const result = await billingRequest(getAccessToken, '/api/create-payment-link', input, { owner: userEmail })
      if (result.state !== 'ready' || !result.link) throw new Error(result.error || 'The payment request is unresolved. Review it in Grow before preparing another.')
    } finally { await billing.refresh() }
  }

  // A Grow link the teacher entered for one student, wrapped for WhatsApp and
  // kept in this browser so it can be sent later (alternativeLinks.js).
  const alternativeLink = async (row, { studentName, phone, lessonStudent, paymentProfile, invoiceDescription, numberOfLessons, previewImage, inputs }, url, agorot) => {
    const owner = userEmail
    const link = await requestAlternativeLink(getAccessToken, { studentName, phone, lessonStudent, paymentProfile, invoiceDescription, numberOfLessons, previewImage, month: shownMonth, alternativeLink: url }, owner)
    const key = invoiceKey(shownMonth, row.student)
    const entry = { link, inputs, version: row.billingStudent?.currentVersion ?? null, agorot, savedAt: Date.now() }
    // Before the first load (owner null) too; that load merges this in.
    setAlternativeLinks(previous => previous.owner === owner || previous.owner === null ? { owner, links: { ...previous.links, [key]: entry } } : previous)
    // A blocked store still leaves the link sendable until the page reloads.
    try { await saveAlternativeLink(owner, key, entry) } catch { /* kept in memory */ }
    return link
  }
  const savedAlternativeLink = row => alternativeLinks.owner === userEmail ? alternativeLinks.links[invoiceKey(shownMonth, row.student)] ?? null : null

  // Saving issues the month's invoices, so the amounts must be final: no open
  // review items, no name conflicts, and a calculation that is up to date.
  const earlier = priceReviewNeeded ? pricesBeforeReview(priceReview, { default_prices: config?.prices, custom_prices: customPrices }) : null
  const changedCharges = !priceReviewNeeded ? [] : priced.flatMap(({ row, amount, override }) => {
    if (override != null) return []
    const type = effectiveStudentType(row, tierOverrides, shownMonth)
    const oldPrices = resolveRowPrices(row.student, type === 'regular', { prices: earlier.default_prices }, earlier.custom_prices?.[row.student])
    const lessons = ['60', '45', '30'].reduce((total, duration) => total + row[`lessons_${duration}`] * Number(oldPrices[duration]), 0)
    const extra = (row.review_items ?? []).reduce((total, item) => {
      const answer = reviewResolution(item, reviewResolutions, shownMonth, row)
      if (answer?.mode === 'fixed') return total + (Number(answer.amount) || 0)
      if (answer?.mode === 'base') {
        const duration = ['60', '45', '30'].find(value => item.minutes >= Number(value))
        return total + (duration ? Number(oldPrices[duration]) : 0)
      }
      if (answer?.mode === 'prorata') return total + Math.round(Math.max(item.minutes ?? 0, 0) / 60 * Number(oldPrices['60']) * 100) / 100
      return total
    }, 0)
    const before = Math.ceil(Math.round((Math.round(lessons * 100) / 100 + extra) * 100) / 100)
    return Number.isFinite(before) && before !== amount ? [{ student: row.student, before, after: amount }] : []
  })
  const saveBlocked = priceReviewNeeded ? 'Review the imported price changes first' : choicesNeedReview ? 'Review conflicting monthly choices first' : stale ? 'Press Calculate again first' : needsReview > 0 ? 'Resolve the review items first' : nameConflicts || aliasesConflict ? 'Resolve the name conflicts first' : null
  const handleSaveMonth = async () => {
    if (!rows?.length || saving || preparing || saveBlocked || billing.loading || billing.error || !billing.data) return
    setSaving(true)
    setActionError(null)
    try {
      const entries = priced.map(({ row, prices, override, amount }) => {
        const chargeAgorot = agorot(amount)
        const lessons = Object.fromEntries(['60', '45', '30'].map(d => [d, row[`lessons_${d}`]]))
        const priceAgorot = Object.fromEntries(['60', '45', '30'].map(d => [d, unitAgorot(prices[d])]))
        const lessonAgorot = ['60', '45', '30'].reduce((n, d) => n + lessons[d] * priceAgorot[d], 0)
        return {
          student: row.student, studentId: findStudent(row.student)?.id ?? null, chargeAgorot, version: findStudent(row.student)?.currentVersion ?? null,
          calculation: override != null
            ? { lessons, prices: priceAgorot, overrideAgorot: chargeAgorot }
            : { lessons, prices: priceAgorot, extraAgorot: chargeAgorot - lessonAgorot },
        }
      })
      const identity = entries.map(({ student, chargeAgorot, calculation }) => [student, chargeAgorot, calculation])
      const signature = JSON.stringify([shownMonth, identity])
      const names = new Set(entries.map(entry => normalizeAlias(entry.student)))
      const ids = entries.map(entry => entry.studentId).filter(Boolean)
      if (names.size !== entries.length || new Set(ids).size !== ids.length) throw new Error('Resolve duplicate student names before saving invoices.')
      const previous = invoiceRun.current?.signature === signature ? invoiceRun.current : null
      const run = { signature, committed: previous?.committed ?? 0, pending: previous?.pending ?? null }
      invoiceRun.current = run
      for (let offset = run.committed; offset < entries.length; offset += 100) {
        const batch = entries.slice(offset, offset + 100)
        const operation = run.pending ?? { batchId: await sha256Hex(JSON.stringify([userEmail, shownMonth, batch])), entries: batch }
        run.pending = operation
        try {
          const reply = await billing.action('saveMonth', operation)
          if (reply?.savedBatchId !== operation.batchId) throw new Error('The invoice save could not be verified. Retry this batch.')
        } catch (error) {
          if (error.status >= 400 && error.status < 500 && !error.retryable) {
            run.pending = null
            await billing.refresh()
          }
          throw error
        }
        run.pending = null
        run.committed = Math.min(offset + 100, entries.length)
      }
      invoiceRun.current = null
    } catch (err) {
      const committed = invoiceRun.current?.committed
      setActionError(committed ? `${committed} invoices saved. ${err.message}` : err.message)
    } finally { setSaving(false) }
  }

  const handlePrepareAll = async () => {
    if (preparing || saving || stale) return
    const eligible = tableRows
      .filter(row => {
        const p = pricedByStudent.get(row.student)
        return canCollect(row) && !row.billingStudent.request && !row.name_conflicts?.length && (row.billing_only || p?.unresolved === 0) && prepareStatus?.[invoiceKey(shownMonth, row.student)] !== 'loading'
      })
      .map(row => ({ row, link: rowLink(row, detailsFor(customerDetails, row)) }))
      .filter(({ row, link }) => link.phone && hasFullName(link.studentName) && isValidAmount(row.billingStudent.remainingAgorot / 100))
    if (!eligible.length) return

    onPreparingChange?.(true)
    setActionError(null)
    onPrepareStatusChange?.(prev => {
      const next = { ...prev }
      for (const { row } of eligible) next[invoiceKey(shownMonth, row.student)] = 'loading'
      return next
    })
    try {
      for (let offset = 0; offset < eligible.length; offset += PREPARE_BATCH) {
        const batch = eligible.slice(offset, offset + PREPARE_BATCH)
        const inputs = await Promise.all(batch.map(({ row, link }) => paymentInput(userEmail, row.billingStudent, shownMonth, link)))
        const results = await requestPaymentLinks(getAccessToken, inputs, userEmail)
        onPrepareStatusChange?.(prev => {
          const next = { ...prev }
          batch.forEach(({ row }, i) => {
            next[invoiceKey(shownMonth, row.student)] = results[i].state === 'ready' ? null : { error: results[i].error || 'Failed to create the link. Try again.' }
          })
          return next
        })
      }
    } catch (err) {
      setActionError(err.message)
      onPrepareStatusChange?.(prev => Object.fromEntries(Object.entries(prev).map(([key, state]) => [key, state === 'loading' ? { error: err.message || 'Failed to create the link. Try again.' } : state])))
    } finally {
      await billing.refresh()
      onPreparingChange?.(false)
    }
  }

  // A failed refresh keeps the last data; export it as balances only when current.
  const exportSavedBalances = !!billing.data && !billing.loading && !billing.error && !aliasesConflict && tableRows.every(saved)
  const handleDownload = () => {
    if (!tableRows.length) return
    // The CSV carries the amounts the table shows (review answers and manual
    // adjustments included), not the bare lesson totals from calculation.
    const status = row => {
      const p = pricedByStudent.get(row.student)
      return p ? csvStatus(row, p.unresolved, p.override != null, p.studentType !== row.student_type) : ''
    }
    const bytes = exportSavedBalances
      ? safeBillingCsvBytes(tableRows.map(row => {
          const student = row.billingStudent
          return {
            ...row,
            student_type: pricedByStudent.get(row.student)?.studentType ?? row.student_type,
            current_charge: student.currentAgorot / 100, prior_balance: student.priorAgorot / 100, paid: student.paidAgorot / 100,
            amount_due: student.remainingAgorot / 100, payment_status: billingStatus(student), status: status(row),
          }
        }))
      : safeTotalsCsvBytes(priced.map(({ row, studentType, amount }) => ({ ...row, student_type: studentType, amount_due: amount, status: status(row) })))
    downloadBlob(new Blob([bytes], { type: 'text/csv;charset=utf-8' }), `${exportSavedBalances ? 'lessons' : 'lesson-estimate'}-${shownMonth}.csv`)
  }

  const currentChargesSaved = !!rows?.length && tableRows.every(saved)
  // Where the month stands: 1 count lessons, 2 review and save, 3 send links.
  // Each step has one filled button; the rest are text buttons.
  const step = !rows?.length ? 1 : !currentChargesSaved ? 2 : 3
  const buttonClass = n => n === step ? styles.btnPrimary : styles.btnText
  const outstanding = (billing.data?.students ?? []).reduce((n, student) => n + student.remainingAgorot, 0)

  return (
    <div className={styles.page}>
      <h2 className={styles.heading}>{COPY.bill.heading}</h2>

      <ol className={styles.steps} aria-label="Steps">
        {COPY.bill.steps.map((label, i) => (
          <li key={label} className={`${styles.step} ${step === i + 1 ? styles.stepCurrent : step > i + 1 ? styles.stepDone : ''}`} aria-current={step === i + 1 ? 'step' : undefined}>
            <span className={styles.stepNumber} aria-hidden="true">{step > i + 1 ? '✓' : i + 1}</span>{label}
          </li>
        ))}
      </ol>

      <div className={styles.controls}>
        <input
          aria-label="Billing month"
          type="month"
          className={styles.monthInput}
          value={month}
          onChange={e => onMonthChange(e.target.value)}
        />
        <button className={buttonClass(1)} onClick={handleRun} disabled={loading || preparing || saving}>
          {loading ? 'Loading…' : 'Calculate'}
        </button>
        {rows?.length > 0 && (
          <button className={buttonClass(2)} onClick={handleSaveMonth} disabled={saving || preparing || !!saveBlocked || billing.loading || billing.error || !billing.data} title={saveBlocked ?? undefined}>
            {saving ? 'Saving…' : currentChargesSaved ? 'Month saved' : 'Save month'}
          </button>
        )}
        {tableRows.length > 0 && (
          <button className={buttonClass(3)} onClick={handlePrepareAll} disabled={preparing || saving || stale || !tableRows.some(canCollect)} title={stale ? 'Press Calculate again first' : undefined}>
            {preparing ? 'Preparing links…' : 'Prepare all links'}
          </button>
        )}
        {rows?.length > 0 && step === 2 && summary && (
          <span className={styles.saveSummary}>{tableRows.length} students · ₪{liveTotal}</span>
        )}
        {tableRows.length > 0 && (
          <button className={`${styles.btnText} ${styles.csv}`} onClick={handleDownload} title={exportSavedBalances ? 'Export saved balances and payment status' : 'Export calculated lessons only; payment status and earlier balances are excluded'}>
            Download CSV
          </button>
        )}
      </div>

      {priceReviewNeeded && <section className={styles.staleNote} aria-label="Imported price changes">
        <p>Review the rounded prices and their effect on {shownMonth} before issuing charges.</p>
        <ul>{priceReview.changes.map(({ path, from, to }) => <li key={path.join('/')}>{path.slice(1).join(' · ')}: ₪{from} → ₪{to}</li>)}</ul>
        {summary && !stale && !loading && !error ? <>
          {changedCharges.length ? <ul>{changedCharges.map(({ student, before, after }) => <li key={student}>{student}: ₪{before} → ₪{after}</li>)}</ul> : <p>No calculated charges changed this month.</p>}
          <button type="button" onClick={() => onAcknowledgePrices?.().catch(err => setActionError(err.message))}>Confirm reviewed prices</button>
        </> : <p>Calculate the month to compare its charges.</p>}
      </section>}
      {(error || actionError || billing.error) && <div className={styles.error} role="alert">{error || actionError || billing.error}</div>}
      {billing.importError && <p role="status">{billing.importError}</p>}
      <ImportWarning billing={billing} />
      {mergeNotice && <p className={styles.staleNote} role="status">
        {mergeNotice.text}
        {mergeNotice.unlink && <> <button type="button" onClick={() => handleUnlinkAlias(mergeNotice.unlink)}>Unlink from billing</button></>}
      </p>}
      {aliasesConflict && <p role="alert">Multiple calendar names map to the same student. Consolidate their lesson charges before collecting or exporting.</p>}
      {!billing.data && <p>Payment status is unavailable until Billing is configured and loaded. Link creation is disabled.</p>}
      {!!rows?.length && !exportSavedBalances && <p>CSV exports the calculated lesson estimate. Saved balances and payment status are included once the month is saved and billing is available.</p>}
      {billing.data && (billing.data.mode !== 'live' || billing.data.recovery) && <p role="status">{COPY.billing.paused(billing.data.recovery ? 'recovery' : 'preview')}</p>}
      {rows?.length > 0 && !currentChargesSaved && <p>Save this month to start tracking its charges. Earlier history counts only if you explicitly record an opening balance. Changes to saved charges require an adjustment under Manage payments.</p>}

      {(summary || billing.data) && (
        <div className={styles.summaryBar}>
          <span>{shownMonth}</span>
          <span>{tableRows.length} students</span>
          {summary && <span className={styles.total}>Total: ₪{liveTotal}</span>}
          {billing.data && <span className={styles.total}>Saved outstanding: ₪{formatMoney(outstanding)}</span>}
          {needsReview > 0 && (
            <span className={styles.reviewNote}>
              {needsReview} {needsReview === 1 ? 'student needs' : 'students need'} review before sending
            </span>
          )}
        </div>
      )}

      {stale && (
        <div className={styles.staleNote} role="status">
          {namesStale && settingsStale ? 'Saved students and Settings' : namesStale ? 'Saved students' : 'Settings'} changed since this calculation. Press Calculate again before sending; links and WhatsApp are paused until then.
        </div>
      )}

      {removed.length > 0 && (
        <div className={styles.removedNote}>
          <span>Removed from {shownMonth}:</span>
          {removed.map(row => (
            <button key={row.student} className={styles.removedChip} onClick={() => handleRestoreRow(row)} disabled={stale} title={stale ? 'Press Calculate again first' : 'Add back to this month'}>
              {row.student} ↺
            </button>
          ))}
          {restoreError && <span className={styles.removedError} role="alert">{restoreError}</span>}
        </div>
      )}

      {tableRows.length > 0 && (
        <EditableTable
          key={shownMonth}
          rows={tableRows}
          config={config}
          customPrices={customPrices}
          onCustomPriceChange={onCustomPriceChange}
          customerDetails={customerDetails}
          onCustomerDetailChange={onCustomerDetailChange}
          month={shownMonth}
          defaultMessage={defaultMessage}
          defaultInvoiceDescription={defaultInvoiceDescription}
          previewImage={previewImage}
          amountOverrides={amountOverrides}
          onAmountOverrideChange={onAmountOverrideChange}
          tierOverrides={tierOverrides}
          onTierOverrideChange={onTierOverrideChange}
          lessonOverrides={lessonOverrides}
          onLessonOverrideChange={onLessonOverrideChange}
          billing={{ ...billing, prepare, alternativeLink, savedAlternativeLink, aliasesConflict, collectionBlocked: priceReviewNeeded || choicesNeedReview || billing.importUnconfirmed, rowLink }}
          prepareStatus={Object.fromEntries(tableRows.map(r => [r.student, prepareStatus?.[invoiceKey(shownMonth, r.student)]]))}
          onRowStatusChange={setRowStatus}
          sendBlocked={stale}
          reviewResolutions={reviewResolutions}
          onReviewResolutionChange={onReviewResolutionChange}
          onRemoveRow={handleRemoveRow}
          onMergeStudents={handleMergeStudents}
          onUnmergeStudent={handleUnmergeStudent}
        />
      )}

      {rows?.length === 0 && !removed.length && !loading && (
        <div className={styles.empty}>No lessons found for {shownMonth}. Any saved outstanding balances are shown above.</div>
      )}
    </div>
  )
}
