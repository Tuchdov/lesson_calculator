import { useState } from 'react'
import { validateIsraeliPhone, buildPaymentMessage, buildWhatsAppUrl, paymentMessageTemplateFor } from '../lib/whatsapp.js'
import { hasFullName, invoiceRecord, invoiceRecordNames, isValidAmount, usableBillingLink } from '../lib/payments.js'
import { BillingActions } from './BillingActions.jsx'
import { usableAlternativeLink } from '../lib/alternativeLinks.js'
import { formatMoney, paymentStatus } from '../lib/billing.js'
import { COPY } from '../lib/copy.js'
import { StatusChip } from './StatusChip.jsx'
import { TYPE_LABEL } from '../lib/priceConstants.js'
import { resolveRowPrices, effectiveStudentType, computeRowAmount, detailsFor, billedLessonCount, reviewResolution, storedReviewResolution, storedReviewNames, reviewItemAmount, baseLessonPrice, proRataPrice, defaultReviewMode, payerName } from '../lib/rowPricing.js'
import styles from './EditableTable.module.css'

const DURATION_COLS = ['60', '45', '30']
const TYPE_CHIP = { regular: styles.chipGreen, non_regular: styles.chipAmber }
const STALE_HINT = 'Press Calculate again first'
const CONFLICT_LABEL = { phone: 'phone', full_name: 'full name', price: 'prices' }
const CONFLICT_HINT = 'These saved spellings disagree, so this is probably two students. Give their calendar events distinct names (e.g. add a surname), or remove the wrong spelling on Custom Prices, then press Calculate again.'

/**
 * The invoice table, grouped by student type, with one editable StudentRow each.
 * @param {object} props Rows plus pricing, override and billing state and callbacks.
 * @returns {import('react').ReactNode} The grouped table.
 */
export function EditableTable({ rows, config, customPrices, onCustomPriceChange, customerDetails, onCustomerDetailChange, month, defaultMessage, amountOverrides, onAmountOverrideChange, lessonOverrides, onLessonOverrideChange, tierOverrides, onTierOverrideChange, billing, prepareStatus, onRowStatusChange, sendBlocked, reviewResolutions, onReviewResolutionChange, onRemoveRow, onMergeStudents, onUnmergeStudent }) {
  const grouped = groupByType(rows)
  const studentNames = (rows ?? []).map(r => r.student).sort((a, b) => a.localeCompare(b, 'he'))
  const [expandedRow, setExpandedRow] = useState(null)

  return (
    <div className={styles.tableWrap}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th>Student</th>
            <th>Type</th>
            <th className={styles.center}>60 min</th>
            <th className={styles.center}>45 min</th>
            <th className={styles.center}>30 min</th>
            <th className={styles.center}>Current charge (₪)</th>
            <th className={styles.center}>{COPY.billing.stillOwed} (₪)</th>
            <th className={styles.center}>WhatsApp</th>
          </tr>
        </thead>
        <tbody>
          {['regular', 'non_regular'].map(type => {
            const typeRows = grouped[type]
            if (!typeRows?.length) return null
            return [
              <GroupHeader key={`h-${type}`} type={type} />,
              ...typeRows.map(row => (
                <StudentRow
                  key={row.student}
                  row={row}
                  config={config}
                  customPrices={customPrices}
                  onCustomPriceChange={onCustomPriceChange}
                  details={detailsFor(customerDetails, row)}
                  onCustomerDetailChange={onCustomerDetailChange}
                  month={month}
                  defaultMessage={defaultMessage}
                  expandedRow={expandedRow}
                  setExpandedRow={setExpandedRow}
                  amountOverride={invoiceRecord(amountOverrides, month, row)}
                  amountOverrideNames={invoiceRecordNames(amountOverrides, month, row)}
                  onAmountOverrideChange={onAmountOverrideChange}
                  studentType={effectiveStudentType(row, tierOverrides, month)}
                  tierOverrideNames={invoiceRecordNames(tierOverrides, month, row)}
                  onTierOverrideChange={onTierOverrideChange}
                  lessonOverrideNames={invoiceRecordNames(lessonOverrides, month, row)}
                  onLessonOverrideChange={onLessonOverrideChange}
                  billing={billing}
                  batchState={prepareStatus?.[row.student]}
                  onRowStatusChange={onRowStatusChange}
                  sendBlocked={sendBlocked}
                  reviewResolutions={reviewResolutions}
                  onReviewResolutionChange={onReviewResolutionChange}
                  onRemove={onRemoveRow}
                  mergeTargets={studentNames.filter(name => name !== row.student)}
                  onMerge={onMergeStudents}
                  onUnmerge={onUnmergeStudent}
                />
              )),
            ]
          })}
        </tbody>
      </table>
    </div>
  )
}

/**
 * The heading row of a student-type group (discounted or full price).
 * @param {object} props type: "regular" or "non_regular".
 * @returns {import('react').ReactNode} The row.
 */
function GroupHeader({ type }) {
  return (
    <tr className={`${styles.groupRow} ${type === 'regular' ? styles.groupRegular : styles.groupNonRegular}`}>
      <td colSpan={8}>
        <span className={`${styles.chip} ${TYPE_CHIP[type]}`}>{TYPE_LABEL[type]}</span>
      </td>
    </tr>
  )
}

/**
 * Render one student's invoice row, including price edits, contact details,
 * payment-link preparation, review items, and WhatsApp actions.
 * @param {object} props Student data, pricing, payment state, and callbacks.
 * @returns {import('react').ReactNode} The invoice row and optional details rows.
 */
function StudentRow({ row, config, customPrices, onCustomPriceChange, details, onCustomerDetailChange, month, defaultMessage, expandedRow, setExpandedRow, amountOverride, amountOverrideNames, onAmountOverrideChange, lessonOverrideNames, onLessonOverrideChange, studentType, tierOverrideNames, onTierOverrideChange, billing, batchState, onRowStatusChange, sendBlocked, reviewResolutions, onReviewResolutionChange, onRemove, mergeTargets, onMerge, onUnmerge }) {
  const { phone, full_name: fullName } = details
  const custom = customPrices?.[row.student]
  // A full-price student can be given the discounted price for this month.
  const discountGranted = studentType !== row.student_type
  const prices = resolveRowPrices(row.student, studentType === 'regular', config, custom)

  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(custom ? { ...custom } : null)
  const [previousCustom, setPreviousCustom] = useState(custom)
  const [phoneInput, setPhoneInput] = useState('')
  const [phoneError, setPhoneError] = useState(false)
  const [nameInput, setNameInput] = useState('')
  const [nameError, setNameError] = useState(false)
  const [editingAmount, setEditingAmount] = useState(false)
  const [amountDraft, setAmountDraft] = useState('')
  const [amountSaveError, setAmountSaveError] = useState(null)
  const [tierSaving, setTierSaving] = useState(false)
  const [tierSaveError, setTierSaveError] = useState(null)
  const [editingCounts, setEditingCounts] = useState(false)
  const [countDraft, setCountDraft] = useState({})
  const [countSaveError, setCountSaveError] = useState(null)
  const [removeError, setRemoveError] = useState(null)
  const [mergeTarget, setMergeTarget] = useState('')
  const [mergeError, setMergeError] = useState(null)
  const [merging, setMerging] = useState(false)
  const [alternativeLinkDraft, setAlternativeLinkDraft] = useState('')
  const [alternativeLinkError, setAlternativeLinkError] = useState('')
  const [alternativeLinkSaving, setAlternativeLinkSaving] = useState(false)

  if (previousCustom !== custom) {
    setPreviousCustom(custom)
    setDraft(custom ? { ...custom } : null)
    setEditing(false)
  }

  const { amount: computedAmount, extra: reviewExtra, unresolved: reviewUnresolved } = computeRowAmount(row, prices, reviewResolutions, month)
  // A row with only a saved balance (no lessons this month) shows its saved charge.
  const roundedAmount = row.billing_only ? (row.billingStudent?.currentAgorot ?? 0) / 100 : amountOverride ?? computedAmount
  const lessonCount = billedLessonCount(row, reviewResolutions, month)
  // An amount override is the teacher's final number, so it settles review.
  const needsReview = !row.billing_only && amountOverride == null && reviewUnresolved > 0
  const hasReviewItems = row.review_items?.length > 0

  // The payer (a child's parent) is who the payment page, invoice and WhatsApp
  // greeting address; the product line names the student.
  const effectiveName = payerName(details, row)
  const messageTemplate = paymentMessageTemplateFor(details, defaultMessage)
  const nameOk = hasFullName(effectiveName)
  const needsDetails = !phone || !nameOk
  // What the ledger would send Grow for this row now (CalculatorPage rowLink).
  const link = billing?.rowLink?.(row, details)
  const student = row.billingStudent
  const request = student?.request
  const linkUsable = !!usableBillingLink(request, link?.inputs)
  // An existing link that can't be sent must be closed in Grow (Manage
  // payments) before another is prepared; the ledger allows one at a time.
  const linkNeedsClosing = !!request && !linkUsable
  const chargeAgorot = Math.round(roundedAmount * 100)
  const saved = !!student && (student.currentVersion !== null ? student.currentAgorot === chargeAgorot : row.billing_only)
  const collectionReady = saved && billing?.data?.mode === 'live' && !billing.data.recovery && !billing.loading && !billing.error && !billing.collectionBlocked && !billing.aliasesConflict && !student.hold && !student.pending.length && student.remainingAgorot > 0
  // Mint progress lives in App (prepareStatus), so it survives page switches.
  const busy = batchState === 'loading' || !!billing?.loading || alternativeLinkSaving
  // A Billing refresh keeps the saved records, so entered links stay usable
  // during it. Only a first load, with no records yet to price them, waits.
  const alternativeLinkBusy = batchState === 'loading' || alternativeLinkSaving || (!!billing?.loading && !billing?.data)
  const errorMessage = batchState?.error || null
  // Saved spellings that contradict each other are probably two students.
  const nameConflict = row.name_conflicts?.length > 0
  // A stale table (sendBlocked) still names the students it was calculated
  // with, so an edit here would save under a spelling that may have been
  // removed or remapped since. Edits wait for Calculate, like sending. A row
  // with only a saved balance has nothing to edit.
  const editLocked = !!sendBlocked || !!row.billing_only
  const sendHint = sendBlocked ? STALE_HINT : !collectionReady ? 'Save this month and resolve any payment review before preparing links.' : undefined

  const handleStartAmountEdit = () => {
    if (editLocked) return
    setAmountDraft(String(roundedAmount))
    setEditingAmount(true)
  }

  const handleSaveAmount = async () => {
    if (editLocked) return
    const v = parseFloat(amountDraft)
    if (isNaN(v)) {
      setEditingAmount(false)
      return
    }
    if (v < 0) {
      setAmountSaveError('Enter 0 or more')
      return
    }
    try {
      await onAmountOverrideChange?.(month, row.student, Math.round(v * 100) / 100)
      setEditingAmount(false)
      setAmountSaveError(null)
    } catch (err) {
      // Keep the edit row open so the value isn't lost and the teacher can retry.
      setAmountSaveError(err.message ?? 'Failed to save. Try again.')
    }
  }

  const handleResetAmount = async () => {
    if (editLocked) return
    try {
      // Clear the adjustment under every spelling it was saved under, so an
      // older one can't reappear after the reset.
      for (const name of new Set([row.student, ...(amountOverrideNames ?? [])])) {
        await onAmountOverrideChange?.(month, name, null)
      }
      setEditingAmount(false)
      setAmountSaveError(null)
    } catch (err) {
      setAmountSaveError(err.message ?? 'Failed to save. Try again.')
    }
  }

  const handleRemove = async () => {
    if (editLocked || busy) return
    setRemoveError(null)
    try {
      await onRemove?.(row)
    } catch (err) {
      setRemoveError(err.message ?? 'Failed to save. Try again.')
    }
  }

  const handleToggleTier = async () => {
    if (editLocked || tierSaving) return
    setTierSaving(true)
    setTierSaveError(null)
    try {
      if (discountGranted) {
        // Clear it under every spelling, so an older one can't reappear. If
        // this stops part way, the spellings still saved keep the row showing
        // "granted", so clicking again clears the rest.
        for (const name of new Set([row.student, ...(tierOverrideNames ?? [])])) {
          await onTierOverrideChange?.(month, name, null)
        }
      } else {
        await onTierOverrideChange?.(month, row.student, 'regular')
      }
    } catch (err) {
      setTierSaveError(err.message ?? 'Failed to save. Try again.')
    } finally {
      setTierSaving(false)
    }
  }

  // The calendar's counts, before any manual change (applyLessonOverride).
  const calendarCounts = row.calendar_lessons ?? { '60': row.lessons_60, '45': row.lessons_45, '30': row.lessons_30 }

  // The count input that takes focus: the first duration with lessons.
  const firstCountCol = DURATION_COLS.find(d => row[`lessons_${d}`] > 0) ?? DURATION_COLS[0]

  /** Opens the lesson-count editor, seeded with the row's current counts; a no-op while another edit is open or the row is stale. */
  const handleStartCountEdit = () => {
    if (editLocked || editing || editingAmount) return
    setCountDraft(Object.fromEntries(DURATION_COLS.map(d => [d, String(row[`lessons_${d}`])])))
    setCountSaveError(null)
    setEditingCounts(true)
  }

  /**
   * Clears the counts under every spelling they were saved under, so an
   * older one can't reappear after a reset.
   * @returns {Promise<void>}
   */
  const clearCounts = async () => {
    for (const name of new Set([row.student, ...(lessonOverrideNames ?? [])])) {
      await onLessonOverrideChange?.(month, name, null)
    }
  }

  /**
   * Validates the draft (whole numbers, 0 or more) and saves it. Counts equal to
   * the calendar's are treated as a reset; other spellings' overrides are cleared.
   * Failures are shown through `countSaveError`.
   * @returns {Promise<void>}
   */
  const handleSaveCounts = async () => {
    if (editLocked) return
    const counts = {}
    for (const d of DURATION_COLS) {
      const raw = (countDraft[d] ?? '').trim()
      const v = raw === '' ? 0 : Number(raw)
      if (!Number.isInteger(v) || v < 0 || v > 1000) {
        setCountSaveError('Enter whole numbers from 0 to 1000')
        return
      }
      counts[d] = v
    }
    try {
      // Back to the calendar's counts is a reset, not an override.
      if (DURATION_COLS.every(d => counts[d] === calendarCounts[d])) await clearCounts()
      else {
        await onLessonOverrideChange?.(month, row.student, counts)
        for (const name of (lessonOverrideNames ?? []).filter(n => n !== row.student)) {
          await onLessonOverrideChange?.(month, name, null)
        }
      }
      setEditingCounts(false)
      setCountSaveError(null)
    } catch (err) {
      setCountSaveError(err.message ?? 'Failed to save. Try again.')
    }
  }

  /** Drops the manual lesson counts and closes the editor, restoring the calendar's counts. */
  const handleResetCounts = async () => {
    if (editLocked) return
    try {
      await clearCounts()
      setEditingCounts(false)
      setCountSaveError(null)
    } catch (err) {
      setCountSaveError(err.message ?? 'Failed to save. Try again.')
    }
  }

  const [savingPrice, setSavingPrice] = useState(false)
  const [priceError, setPriceError] = useState(null)

  const handleSave = async () => {
    if (editLocked || savingPrice) return
    const parsed = {}
    for (const d of DURATION_COLS) {
      const v = parseFloat(draft?.[d])
      parsed[d] = isNaN(v) ? prices[d] : v
    }
    // Only the tier the row is billed at changes (the discounted one on a
    // granted row); the other keeps what it bills today, so editing the full
    // price never moves the discount and vice versa.
    const update = {
      regular: resolveRowPrices(row.student, true, config, custom),
      non_regular: resolveRowPrices(row.student, false, config, custom),
      [studentType]: parsed,
    }
    // A rate saved under other spellings of this student moves with it, so the
    // spellings don't end up with two different prices (a name conflict).
    const priced = row.name_conflicts?.length ? [] : (row.aliases ?? []).filter(a => customPrices?.[a])
    setPriceError(null)
    setSavingPrice(true)
    try {
      await onCustomPriceChange?.([row.student, ...priced], update)
      setEditing(false)
    } catch (error) {
      setPriceError(error.message)
    } finally {
      setSavingPrice(false)
    }
  }

  const isExpanded = expandedRow === row.student
  const alternativeLinkOpen = expandedRow === `alternative:${row.student}`
  const reviewOpen = expandedRow === `review:${row.student}`
  const toggleReview = () => setExpandedRow(reviewOpen ? null : `review:${row.student}`)
  const mergeOpen = expandedRow === `merge:${row.student}`
  const mergedNames = row.merged_names ?? []
  const canMerge = !!onMerge && !row.billing_only && (mergeTargets?.length > 0 || mergedNames.length > 0)

  /** Opens or closes the merge panel, starting with no target picked. */
  const toggleMerge = () => {
    setMergeTarget('')
    setMergeError(null)
    setExpandedRow(mergeOpen ? null : `merge:${row.student}`)
  }

  /**
   * Bills this student as the picked one from now on (App recalculates), and
   * closes the panel; a failed save keeps it open with the error.
   * @returns {Promise<void>}
   */
  const handleMerge = async () => {
    if (editLocked || merging || !mergeTarget) return
    setMerging(true)
    setMergeError(null)
    try {
      await onMerge?.(row.student, mergeTarget)
      setExpandedRow(null)
    } catch (err) {
      setMergeError(err.message ?? 'Failed to save. Try again.')
    } finally {
      setMerging(false)
    }
  }

  /**
   * Gives a name merged into this student its own row again.
   * @param {string} name The merged calendar name.
   * @returns {Promise<void>}
   */
  const handleUnmerge = async (name) => {
    if (editLocked || merging) return
    setMerging(true)
    setMergeError(null)
    try {
      await onUnmerge?.(name)
    } catch (err) {
      setMergeError(err.message ?? 'Failed to save. Try again.')
    } finally {
      setMerging(false)
    }
  }

  const handleToggleExpand = () => {
    if (isExpanded) {
      setExpandedRow(null)
      setPhoneInput('')
      setPhoneError(false)
      setNameInput('')
      setNameError(false)
    } else {
      setExpandedRow(row.student)
      setPhoneInput('')
      setPhoneError(false)
      setNameInput(fullName ?? '')
      setNameError(false)
    }
  }

  const handleSaveDetails = async () => {
    if (editLocked) return
    if (!phone) {
      if (!validateIsraeliPhone(phoneInput)) {
        setPhoneError(true)
        return
      }
    }
    let nextFullName
    if (!nameOk) {
      const trimmed = nameInput.trim()
      if (!hasFullName(trimmed)) {
        setNameError(true)
        return
      }
      nextFullName = trimmed
    }
    const updates = {}
    if (!phone) updates.phone = phoneInput
    if (nextFullName) updates.full_name = nextFullName
    await onCustomerDetailChange?.(row.student, updates)
    setExpandedRow(null)
  }

  // What an entered link is for: the saved balance when there is one, else
  // this month's charge. A saved link is only offered for this same amount.
  const alternativeLinkAgorot = student ? student.remainingAgorot : chargeAgorot

  // Unlike editLocked, rows that only carry saved debt (billing_only) can
  // still get an entered link, so earlier debt can be collected. An open
  // ledger link doesn't block it: resending an old Grow link is the point.
  const alternativeLinkBlocked = !!sendBlocked || needsReview || nameConflict || needsDetails || !(alternativeLinkAgorot > 0)

  const handleSaveAlternativeLink = async () => {
    if (alternativeLinkBlocked || alternativeLinkBusy || !link) return
    const value = alternativeLinkDraft.trim()
    if (!/^https:\/\/pay\.grow\.link\/[A-Za-z0-9~_-]{1,200}$/.test(value)) {
      setAlternativeLinkError('יש להזין קישור תקין מ־https://pay.grow.link/')
      return
    }
    setAlternativeLinkError('')
    setAlternativeLinkSaving(true)
    onRowStatusChange?.(row.student, 'loading')
    try {
      await billing.alternativeLink(row, link, value, alternativeLinkAgorot)
      setAlternativeLinkDraft('')
    } catch (err) {
      setAlternativeLinkError(err.message ?? 'Failed to save the link. Try again.')
    } finally {
      onRowStatusChange?.(row.student, null)
      setAlternativeLinkSaving(false)
    }
  }

  // The entered link saved in this browser, until the payer, phone, invoice
  // text or saved invoice changes or nothing is owed (alternativeLinks.js).
  const alternativeLinkReady = usableAlternativeLink(billing?.savedAlternativeLink?.(row), link?.inputs, student, alternativeLinkAgorot)
  const alternativeLinkDate = alternativeLinkReady && new Date(alternativeLinkReady.savedAt).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric' })

  // Sends the entered link for what the student owes now: the saved balance
  // when there is one, else this month's charge.
  const handleSendAlternativeLink = () => {
    if (alternativeLinkBusy || alternativeLinkBlocked || !alternativeLinkReady) return
    const msg = buildPaymentMessage(effectiveName, alternativeLinkAgorot / 100, month, messageTemplate, lessonCount, alternativeLinkReady.link)
    window.open(buildWhatsAppUrl(phone, msg), '_blank', 'noopener')
  }

  const mintLink = async () => {
    if (!isValidAmount((student?.remainingAgorot ?? 0) / 100)) {
      onRowStatusChange?.(row.student, { error: 'Invalid amount.' })
      return
    }
    onRowStatusChange?.(row.student, 'loading')
    try {
      if (!collectionReady) throw new Error('Save this month and resolve any payment review before preparing links.')
      await billing.prepare(student, link)
      onRowStatusChange?.(row.student, null)
    } catch (err) {
      onRowStatusChange?.(row.student, { error: err.message ?? 'Failed to create the link. Try again.' })
    }
  }

  const handleSendClick = async () => {
    if (busy || needsReview || nameConflict || sendBlocked || !collectionReady) return
    if (linkUsable) {
      // The whole balance due, earlier months included, is what the link charges.
      const msg = buildPaymentMessage(effectiveName, student.remainingAgorot / 100, month, messageTemplate, lessonCount, request.link)
      window.open(buildWhatsAppUrl(phone, msg), '_blank', 'noopener')
      return
    }
    await mintLink()
  }


  return (
    <>
      <tr className={styles.row}>
        <td>
          <span className={styles.studentCell}>
            {onRemove && !row.billing_only && (
              <button
                className={styles.removeBtn}
                onClick={handleRemove}
                disabled={editLocked || busy}
                aria-label={`Remove ${row.student} from ${month}`}
                title={editLocked ? STALE_HINT : `Remove from ${month} only — nothing saved for this student is deleted`}
              >
                ✕
              </button>
            )}
            {canMerge && (
              <button
                className={styles.removeBtn}
                onClick={toggleMerge}
                aria-expanded={mergeOpen}
                aria-label={`Merge ${row.student} with another student`}
                title="Same person under another name? Merge them into one student"
              >
                ⇄
              </button>
            )}
            <bdi dir="auto">{row.student}</bdi>
            {student && paymentStatus(student, month).status === 'check' && <StatusChip status="check" />}
            {custom && <span className={styles.customBadge}>custom</span>}
            {mergedNames.length > 0 && (
              <span className={styles.customBadge} title={`Calendar events named ${mergedNames.join(', ')} are billed as ${row.student}`}>
                merged
              </span>
            )}
            {row.calendar_lessons && (
              <span
                className={styles.customBadge}
                title={`Lesson count changed manually. Calendar: ${DURATION_COLS.map(d => `${calendarCounts[d]}×${d}`).join(', ')} min`}
              >
                lessons edited
              </span>
            )}
          </span>
          {removeError && <div className={styles.phoneErrorMsg} role="alert">{removeError}</div>}
          {nameConflict && (
            <span className={styles.conflictChip} title={`${CONFLICT_HINT} Saved as: ${[row.student, ...(row.aliases ?? [])].join(' / ')}`}>
              ⚠️ two students? different {row.name_conflicts.map(f => CONFLICT_LABEL[f] ?? f).join(' / ')}
            </span>
          )}
          {hasReviewItems && (
            needsReview ? (
              <button className={styles.reviewChip} onClick={toggleReview} title="Lessons with a non-standard duration — choose how to charge them">
                ⚠️ {reviewUnresolved} not counted
              </button>
            ) : (
              <button className={styles.reviewChipDone} onClick={toggleReview} title="Review how non-standard lessons are charged">
                +₪{reviewExtra} extra
              </button>
            )
          )}
        </td>
        <td>
          {row.student_type === 'non_regular' ? (
            <button
              className={`${styles.chip} ${styles.chipToggle} ${TYPE_CHIP[studentType]}`}
              onClick={handleToggleTier}
              disabled={editLocked || tierSaving}
              aria-pressed={discountGranted}
              title={editLocked ? STALE_HINT : discountGranted
                ? 'Discount granted for this month — click to charge the full price'
                : 'Click to give the discounted price this month'}
            >
              {TYPE_LABEL[studentType]}
              {discountGranted && <span className={styles.grantedBadge}>granted</span>}
            </button>
          ) : (
            <span className={`${styles.chip} ${TYPE_CHIP[studentType]}`}>
              {TYPE_LABEL[studentType]}
            </span>
          )}
          {tierSaveError && <div className={styles.phoneErrorMsg} role="alert">{tierSaveError}</div>}
        </td>
        {DURATION_COLS.map(d => (
          <td
            key={d}
            className={styles.center}
            title={row[`lessons_${d}`] > 0 || editLocked ? undefined : `Double-click to add ${d}-min lessons`}
            onDoubleClick={row[`lessons_${d}`] > 0 || editingCounts ? undefined : handleStartCountEdit}
          >
            {editingCounts ? (
              <span>
                <input
                  className={styles.priceInput}
                  aria-label={`${d}-min lessons`}
                  inputMode="numeric"
                  value={countDraft[d] ?? ''}
                  onChange={e => { setCountDraft(prev => ({ ...prev, [d]: e.target.value })); setCountSaveError(null) }}
                  onKeyDown={e => e.key === 'Enter' && handleSaveCounts()}
                  autoFocus={d === firstCountCol}
                /> × <span className={styles.priceMuted}>₪{prices[d]}</span>
              </span>
            ) : row[`lessons_${d}`] > 0 && (
              <span>
                <span
                  className={styles.priceEditable}
                  title={editLocked ? STALE_HINT : 'Double-click to change the number of lessons this month'}
                  onDoubleClick={handleStartCountEdit}
                >
                  {row[`lessons_${d}`]}
                </span> × {editing
                  ? <input
                      className={styles.priceInput}
                      value={draft?.[d] ?? prices[d]}
                      onChange={e => setDraft(prev => ({ ...prev, [d]: e.target.value }))}
                      // Locked while saving, so a later edit can't be dropped when the save closes the editor.
                      // Read-only rather than disabled keeps keyboard focus if the save fails.
                      readOnly={savingPrice}
                      autoFocus
                    />
                  : <span
                      className={styles.priceEditable}
                      title={editLocked ? STALE_HINT : "Double-click to change this student's ₪/lesson rate"}
                      onDoubleClick={() => {
                        if (editingAmount || editingCounts || editLocked) return
                        setDraft({ '60': prices['60'], '45': prices['45'], '30': prices['30'] })
                        setEditing(true)
                      }}
                    >
                      ₪{prices[d]}
                    </span>
                }
              </span>
            )}
          </td>
        ))}
        <td className={`${styles.center} ${styles.amount}`}>
          {editingAmount ? (
            <div className={styles.amountEditRow}>
              <input
                className={styles.amountInput}
                value={amountDraft}
                onChange={e => setAmountDraft(e.target.value)}
                autoFocus
              />
              <button className={styles.miniSave} onClick={handleSaveAmount} title="Save">✓</button>
              <button className={styles.miniCancel} onClick={() => { setEditingAmount(false); setAmountSaveError(null) }} title="Cancel">✕</button>
              {amountOverride != null && (
                <button className={styles.miniReset} onClick={handleResetAmount} title="Reset to calculated amount">↺</button>
              )}
              {amountSaveError && <span className={styles.phoneErrorMsg}>{amountSaveError}</span>}
            </div>
          ) : editingCounts ? (
            <div className={styles.amountEditRow}>
              <span className={styles.amountValue}>₪{roundedAmount}</span>
              <button className={styles.miniSave} onClick={handleSaveCounts} title="Save lesson count">✓</button>
              <button className={styles.miniCancel} onClick={() => { setEditingCounts(false); setCountSaveError(null) }} title="Cancel">✕</button>
              {row.calendar_lessons && (
                <button className={styles.miniReset} onClick={handleResetCounts} title="Reset to the calendar's lesson count">↺</button>
              )}
              {countSaveError && <span className={styles.phoneErrorMsg}>{countSaveError}</span>}
            </div>
          ) : editing ? (
            <div className={styles.amountEditRow}>
              <span className={styles.amountValue}>₪{roundedAmount}</span>
              <button className={styles.miniSave} onClick={handleSave} title="Save price" aria-disabled={savingPrice}>✓</button>
              <button className={styles.miniCancel} onClick={() => { if (savingPrice) return; setEditing(false); setPriceError(null) }} title="Cancel" aria-disabled={savingPrice}>✕</button>
              {priceError && <span role="alert" className={styles.phoneErrorMsg}>{priceError}</span>}
            </div>
          ) : (
            <span
              className={styles.amountEditable}
              title={editLocked ? STALE_HINT : 'Double-click to set a one-off amount due for this invoice'}
              onDoubleClick={() => {
                if (editing || editingCounts) return
                handleStartAmountEdit()
              }}
            >
              ₪{roundedAmount}
              {amountOverride != null && (
                <span className={styles.adjustedBadge} title="Manually adjusted — double-click to change or reset">adjusted</span>
              )}
            </span>
          )}
        </td>
        <td className={styles.center}>
          <span className={styles.owed}>{student ? `₪${formatMoney(student.remainingAgorot)}` : billing?.error ? 'Status unavailable' : COPY.billing.notBilled}</span>
          {student && !saved && <p>Charge differs from saved invoice. Save or adjust it first.</p>}
          {student && <BillingActions student={student} billing={billing} previewCharge={chargeAgorot}
            contact={{ phone, payer: effectiveName, template: messageTemplate }}
            calculation={sendBlocked || row.billing_only || nameConflict || reviewUnresolved > 0 ? undefined : { month, lessons: lessonCount }}
          />}
        </td>
        <td className={styles.waCell}>
          <button className={styles.alternativeLinkBtn} onClick={() => { setAlternativeLinkDraft(''); setAlternativeLinkError(''); setExpandedRow(alternativeLinkOpen ? null : `alternative:${row.student}`) }} disabled={alternativeLinkBlocked || alternativeLinkBusy} title={alternativeLinkReady ? `קישור חלופי שמור מ־${alternativeLinkDate}` : 'הזן קישור Grow חלופי לשליחה ב־WhatsApp'}>{alternativeLinkReady ? 'קישור חלופי ✓' : 'קישור חלופי'}</button>
          {nameConflict ? (
            <span className={`${styles.waChipMissing} ${styles.waChipStatic}`} title={`${CONFLICT_HINT} Saved as: ${[row.student, ...(row.aliases ?? [])].join(' / ')}`}>
              ⚠️ שני תלמידים?
            </span>
          ) : needsReview ? (
            <button className={`${styles.waChipMissing} ${reviewOpen ? styles.waChipActive : ''}`} onClick={toggleReview}>
              ⚠️ דרושה בדיקה
            </button>
          ) : needsDetails ? (
            <button className={`${styles.waChipMissing} ${isExpanded ? styles.waChipActive : ''}`} onClick={handleToggleExpand} disabled={editLocked && !isExpanded} title={editLocked ? STALE_HINT : undefined}>
              {!phone ? '📱 הוסף טלפון' : '⚠️ הוסף שם משלם'}
            </button>
          ) : errorMessage ? (
            <button className={styles.waChipError} onClick={handleSendClick} title={sendHint ?? errorMessage} disabled={busy || sendBlocked || !collectionReady}>
              {busy ? '…' : '⚠️ נסה שוב'}
            </button>
          ) : linkUsable ? (
            <span className={styles.waReadyGroup}>
              <button className={styles.waChipReady} onClick={handleSendClick} disabled={busy || sendBlocked || !collectionReady} title={sendHint}>📱 שלח</button>
            </span>
          ) : linkNeedsClosing ? (
            <span className={`${styles.waChipMissing} ${styles.waChipStatic}`} title={request.inputs && request.inputs === link?.inputs ? 'This link needs review. Resolve it in Grow under Manage payments before preparing another.' : 'Payment details changed since this link was made. Close it in Grow and record that under Manage payments before preparing another.'}>
              ⚠️ קישור קיים
            </span>
          ) : (
            <button className={styles.waChipPrepare} onClick={handleSendClick} disabled={busy || sendBlocked || !collectionReady} title={sendHint ?? "Creates the payment link — click again to send once it's ready"}>
              {busy ? '…' : '🔗 הכן קישור'}
            </button>
          )}
        </td>
      </tr>
      {alternativeLinkOpen && (
        <tr className={styles.expandRow}>
          <td colSpan={7} className={styles.expandCell}>
            <div className={styles.expandInner}>
              <label className={styles.expandLabel} htmlFor={`alternative-link-${row.student}`}>קישור Grow חלופי:</label>
              <input id={`alternative-link-${row.student}`} type="url" className={styles.phoneInput} style={{ width: 320 }} placeholder="https://..." value={alternativeLinkDraft} onChange={e => { setAlternativeLinkDraft(e.target.value); setAlternativeLinkError('') }} readOnly={alternativeLinkSaving} dir="ltr" />
              <button className={styles.btnSavePhone} onClick={handleSaveAlternativeLink} disabled={alternativeLinkBlocked || alternativeLinkBusy}>{alternativeLinkSaving ? '…' : 'שמור'}</button>
              <button className={styles.btnCancelPhone} onClick={() => setExpandedRow(null)} disabled={alternativeLinkSaving}>ביטול</button>
              {alternativeLinkReady && <button className={styles.waChipReady} onClick={handleSendAlternativeLink} disabled={alternativeLinkBusy || alternativeLinkBlocked} title={`נשמר ${alternativeLinkDate}`}>📱 שלח קישור חלופי · {alternativeLinkDate}</button>}
              {alternativeLinkError && <span className={styles.phoneErrorMsg} role="alert">{alternativeLinkError}</span>}
            </div>
          </td>
        </tr>
      )}
      {isExpanded && (
        <tr className={styles.expandRow}>
          <td colSpan={8} className={styles.expandCell}>
            <div className={styles.expandInner}>
              <span className={styles.expandLabel}>{phone ? `שם המשלם עבור ${row.student}:` : `📱 ${row.student}:`}</span>
              {!phone && (
                <div className={styles.expandInputWrap}>
                  <input
                    type="tel"
                    className={`${styles.phoneInput} ${phoneError ? styles.phoneInputError : ''}`}
                    placeholder="050-1234567"
                    value={phoneInput}
                    onChange={e => { setPhoneInput(e.target.value); setPhoneError(false) }}
                    onKeyDown={e => e.key === 'Enter' && handleSaveDetails()}
                    autoFocus
                    dir="ltr"
                  />
                  {phoneError && <div className={styles.phoneErrorMsg}>פורמט שגוי — דוגמה: 050-1234567</div>}
                </div>
              )}
              {!nameOk && (
                <div className={styles.expandInputWrap}>
                  <input
                    type="text"
                    className={`${styles.phoneInput} ${nameError ? styles.phoneInputError : ''}`}
                    placeholder="שם פרטי ומשפחה"
                    title="Who pays: the student, or a parent for a young student"
                    aria-label={`שם המשלם עבור ${row.student}`}
                    value={nameInput}
                    onChange={e => { setNameInput(e.target.value); setNameError(false) }}
                    onKeyDown={e => e.key === 'Enter' && handleSaveDetails()}
                    dir="rtl"
                  />
                  {nameError && <div className={styles.phoneErrorMsg}>נדרש שם פרטי ושם משפחה של המשלם</div>}
                </div>
              )}
              <button className={styles.btnSavePhone} onClick={handleSaveDetails} disabled={editLocked} title={editLocked ? STALE_HINT : undefined}>שמור</button>
              <button className={styles.btnCancelPhone} onClick={handleToggleExpand}>ביטול</button>
            </div>
          </td>
        </tr>
      )}
      {mergeOpen && (
        <tr className={styles.expandRow}>
          <td colSpan={8} className={styles.expandCell}>
            <div className={styles.reviewList}>
              {mergedNames.map(name => (
                <div key={name} className={styles.expandInner}>
                  <span className={styles.expandLabel}>Events named “{name}” are billed as {row.student}.</span>
                  <button className={styles.btnCancelPhone} onClick={() => handleUnmerge(name)} disabled={editLocked || merging} title={editLocked ? STALE_HINT : 'Give this name its own row again'}>
                    הפרד
                  </button>
                </div>
              ))}
              {mergeTargets?.length > 0 && (
                <div className={styles.expandInner}>
                  <label className={styles.expandLabel} htmlFor={`merge-${row.student}`}>Bill {row.student} as:</label>
                  <select
                    id={`merge-${row.student}`}
                    className={styles.phoneInput}
                    value={mergeTarget}
                    onChange={e => { setMergeTarget(e.target.value); setMergeError(null) }}
                    dir="auto"
                  >
                    <option value="">Choose a student…</option>
                    {mergeTargets.map(name => <option key={name} value={name}>{name}</option>)}
                  </select>
                  <button className={styles.btnSavePhone} onClick={handleMerge} disabled={editLocked || merging || !mergeTarget} title={editLocked ? STALE_HINT : undefined}>
                    {merging ? '…' : 'מזג'}
                  </button>
                  <button className={styles.btnCancelPhone} onClick={toggleMerge}>ביטול</button>
                </div>
              )}
              <div className={styles.reviewHint}>
                From now on, calendar events under this name count as the chosen student&apos;s lessons, this month and every later one. Adjustments saved for this month under the old name are not carried over.
              </div>
              {mergeError && <span className={styles.phoneErrorMsg} role="alert">{mergeError}</span>}
            </div>
          </td>
        </tr>
      )}
      {reviewOpen && (
        <tr className={styles.expandRow}>
          <td colSpan={8} className={styles.expandCell}>
            <div className={styles.reviewList}>
              {row.review_items.map(item => (
                <ReviewItem
                  key={item.id}
                  item={item}
                  prices={prices}
                  resolution={reviewResolution(item, reviewResolutions, month, row)}
                  stored={storedReviewResolution(item, reviewResolutions, month, row)}
                  locked={editLocked}
                  onSave={async resolution => {
                    if (editLocked) return
                    // Answers under older spellings are cleared, so the one
                    // just saved (or the cleared state) is what shows.
                    const older = storedReviewNames(item, reviewResolutions, month, row).filter(n => n !== row.student)
                    await onReviewResolutionChange?.(month, row.student, item.id, resolution)
                    for (const name of older) await onReviewResolutionChange?.(month, name, item.id, null)
                    // The last open item answered: the row is settled, so the panel closes.
                    const othersSettled = row.review_items.every(other => other.id === item.id || reviewResolution(other, reviewResolutions, month, row))
                    if (resolution && othersSettled) setExpandedRow(null)
                  }}
                />
              ))}
              {amountOverride != null && (
                <div className={styles.reviewHint}>The amount is manually adjusted, so these choices don't change it.</div>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

const REVIEW_MODE_LABEL = { prorata: 'Pro-rata', base: 'Standard lesson only', fixed: 'Fixed amount', free: "Don't charge" }

/**
 * One lesson of a non-standard length, with the ways to charge it and
 * save/clear buttons.
 * @param {object} props item, prices, resolution (applied), stored (saved),
 *   locked and onSave.
 * @returns {import('react').ReactNode} The item.
 */
function ReviewItem({ item, prices, resolution, stored, locked, onSave }) {
  const [mode, setMode] = useState(() => resolution?.mode ?? defaultReviewMode(item, prices))
  const [fixedAmount, setFixedAmount] = useState(() => (resolution?.mode === 'fixed' ? String(resolution.amount) : ''))
  const [error, setError] = useState(null)

  const base = baseLessonPrice(item.minutes ?? 0, prices)
  const optionAmount = {
    prorata: proRataPrice(item.minutes, prices),
    base,
    free: 0,
  }
  const date = new Date(item.start).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric' })

  const persist = async (next) => {
    try {
      await onSave(next)
      setError(null)
    } catch (err) {
      setError(err.message ?? 'Failed to save. Try again.')
    }
  }

  const handleSave = async () => {
    let next = { mode }
    if (mode === 'fixed') {
      const v = parseFloat(fixedAmount)
      if (isNaN(v) || v < 0) {
        setError('Enter an amount')
        return
      }
      next = { mode, amount: Math.round(v * 100) / 100 }
    }
    await persist(next)
  }

  return (
    <div className={styles.reviewItem}>
      <div className={styles.reviewTitle}>
        <span dir="rtl">{item.summary}</span>
        <span className={styles.reviewMeta}>{date} · {item.minutes ?? '?'} min</span>
        {resolution && (
          <span className={styles.reviewMeta}>
            → ₪{reviewItemAmount(item, resolution, prices)} ({REVIEW_MODE_LABEL[resolution.mode]}{!stored ? ', make-up phrase' : ''})
          </span>
        )}
      </div>
      <div className={styles.reviewOptions}>
        {['prorata', 'base', 'fixed', 'free'].filter(m => m !== 'base' || base > 0).map(m => (
          <label key={m} className={styles.reviewOption}>
            <input type="radio" name={`review-${item.id}`} checked={mode === m} onChange={() => { setMode(m); setError(null) }} />
            {REVIEW_MODE_LABEL[m]}
            {m === 'fixed'
              ? (
                <input
                  className={styles.amountInput}
                  value={fixedAmount}
                  placeholder="₪"
                  onFocus={() => setMode('fixed')}
                  onChange={e => { setFixedAmount(e.target.value); setError(null) }}
                />
              )
              : <span className={styles.reviewMeta}>₪{optionAmount[m]}</span>}
          </label>
        ))}
        <button className={styles.btnSavePhone} onClick={handleSave} disabled={locked} title={locked ? STALE_HINT : undefined}>שמור</button>
        {stored && <button className={styles.btnCancelPhone} onClick={() => persist(null)} disabled={locked} title={locked ? STALE_HINT : undefined}>נקה</button>}
        {error && <span className={styles.phoneErrorMsg}>{error}</span>}
      </div>
    </div>
  )
}

/**
 * Rows by student type, each sorted by name in Hebrew order.
 * @param {object[]} [rows] The rows.
 * @returns {{regular: object[], non_regular: object[]}} The groups.
 */
function groupByType(rows = []) {
  const g = { regular: [], non_regular: [] }
  for (const r of rows) g[r.student_type]?.push(r)
  for (const type of Object.keys(g)) g[type].sort((a, b) => a.student.localeCompare(b.student, 'he'))
  return g
}

