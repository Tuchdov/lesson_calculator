import { useEffect, useMemo, useRef, useState } from 'react'
import { COPY } from '../lib/copy.js'
import { attentionCount, formatMoney, formatShekels, monthLabel, NEEDS_ACTION, previousMonth, summarizePayments, toAgorot } from '../lib/billing.js'
import { MARK_PAID_EVIDENCE, invoiceTemplateFor, linkInputs, usableBillingLink } from '../lib/payments.js'
import { detailsFor, payerName, lessonStudentName } from '../lib/rowPricing.js'
import { buildReminderMessage, buildWhatsAppUrl, paymentMessageTemplateFor, validateIsraeliPhone } from '../lib/whatsapp.js'
import { AttentionPanel } from './AttentionPanel.jsx'
import { BillingActions } from './BillingActions.jsx'
import { StatusChip } from './StatusChip.jsx'
import styles from './PaymentsPage.module.css'
import { ImportWarning } from './ImportWarning.jsx'

const P = COPY.payments
const FILTERS = ['action', 'paid', 'all']
const SKELETON_ROWS = 6
const TOAST_MS = 6000

/**
 * The month after a month key.
 * @param {string} month Month key.
 * @returns {string} The next month key.
 */
function nextMonth(month) {
  const [year, mm] = month.split('-').map(Number)
  return mm === 12 ? `${year + 1}-01` : `${year}-${String(mm + 1).padStart(2, '0')}`
}

/**
 * A billing student as a calendar row, for the saved-details helpers.
 * @param {object} student The billing view's student.
 * @returns {object} student (name) and aliases.
 */
function studentRow(student) {
  return { student: student.name, aliases: student.aliases }
}

/**
 * The lesson count a link was minted with, from its linkInputs() fingerprint.
 * @param {object} [request] The student's payment request.
 * @returns {(number | undefined)} The count, if the invoice text used it.
 */
function linkedLessonCount(request) {
  try { return JSON.parse(request?.inputs ?? '{}').lessons } catch { return undefined }
}

/**
 * Whether a row belongs under a filter chip.
 * @param {string} filter action, paid or all.
 * @param {string} status The row's status.
 * @returns {boolean} Whether it shows.
 */
function inFilter(filter, status) {
  if (filter === 'action') return NEEDS_ACTION.has(status)
  if (filter === 'paid') return status === 'paid'
  return true
}

/**
 * The home page: who owes what for a month and what to do about it, from the
 * billing ledger alone (no Calculate). Each row offers one next step: remind,
 * mark paid, review, or add a phone; the step opens inline under the row.
 * @param {object} props billing (useBilling for `month`), month, onMonthChange,
 *   customerDetails, onCustomerDetailChange, onNavigate, defaultMessage and defaultInvoiceDescription.
 * @returns {import('react').ReactNode} The Payments page.
 */
export function PaymentsPage({ billing, month, onMonthChange, customerDetails, onCustomerDetailChange, onNavigate, defaultMessage, defaultInvoiceDescription }) {
  const [filter, setFilter] = useState('action')
  const [sort, setSort] = useState({ key: 'status', dir: 'ascending' })
  const [open, setOpen] = useState(null)
  const [showAttention, setShowAttention] = useState(false)
  const [toast, setToast] = useState(null)
  // The last answer stays on screen, dimmed, when a refresh fails.
  const [last, setLast] = useState({ data: null, at: null })
  if (billing.data && billing.data !== last.data) setLast({ data: billing.data, at: new Date() })
  const data = billing.data ?? (last.data?.month === month ? last.data : null)
  const triggers = useRef(new Map())

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(null), TOAST_MS)
    return () => clearTimeout(timer)
  }, [toast])

  const summary = useMemo(() => summarizePayments(data?.students, month), [data, month])
  const notices = attentionCount(data)
  const freshBilling = { ...billing, data }
  const paused = !!data && (data.mode !== 'live' || data.recovery)
  const anyBilled = !!data?.students.some(s => s.invoices.length)

  const rows = useMemo(() => {
    const shown = summary.rows.filter(r => inFilter(filter, r.status))
    if (sort.key === 'status') return sort.dir === 'ascending' ? shown : [...shown].reverse()
    const compare = sort.key === 'owes'
      ? (a, b) => a.student.remainingAgorot - b.student.remainingAgorot
      : (a, b) => a.student.name.localeCompare(b.student.name, 'he')
    return [...shown].sort((a, b) => sort.dir === 'ascending' ? compare(a, b) : compare(b, a))
  }, [summary.rows, filter, sort])

  const toggleSort = key => setSort(prev => ({ key, dir: prev.key === key && prev.dir === 'ascending' ? 'descending' : 'ascending' }))

  /**
   * Opens a row's panel, or closes it when that one is already open.
   * @param {string} id The billing student's id.
   * @param {string} mode pay, remind, phone, review or history.
   * @param {HTMLElement} [trigger] Where focus returns on close.
   * @returns {void}
   */
  const openPanel = (id, mode, trigger) => {
    if (trigger) triggers.current.set(id, trigger)
    setOpen(prev => prev?.month === month && prev.id === id && prev.mode === mode ? null : { id, mode, month })
  }
  const closePanel = () => {
    const trigger = open && triggers.current.get(open.id)
    setOpen(null)
    trigger?.focus()
  }

  // A notice or the toast's Correct… opens the student's payment actions,
  // under All so the row is there whatever its status.
  const review = id => {
    setFilter('all')
    setOpen({ id, mode: 'review', month })
  }

  const counts = [
    summary.counts.overdue && `${summary.counts.overdue} overdue`,
    summary.counts.check && `${summary.counts.check} to check`,
    summary.counts.waiting && `${summary.counts.waiting} waiting`,
    summary.counts.paid && `${summary.counts.paid} paid`,
  ].filter(Boolean)
  const filterCount = { action: summary.counts.overdue + summary.counts.check + summary.counts.waiting, paid: summary.counts.paid, all: summary.rows.length }

  return (
    <div className={styles.page}>
      <div className={styles.content}>
        <header className={styles.header}>
          <h2 className={styles.heading}>{P.heading}</h2>
          <div className={styles.monthPicker} role="group" aria-label={P.month}>
            <button type="button" className={styles.iconBtn} onClick={() => onMonthChange(previousMonth(month))} aria-label="Previous month">‹</button>
            <span className={styles.monthLabel} aria-live="polite">{monthLabel(month)}</span>
            <button type="button" className={styles.iconBtn} onClick={() => onMonthChange(nextMonth(month))} aria-label="Next month">›</button>
          </div>
        </header>

        {paused && <p className={styles.banner} role="status">{data.recovery ? P.paused : P.previewPaused}</p>}

        {billing.error && (
          <div className={styles.alert} role="alert">
            <span>{P.loadError}: {billing.error}</span>
            <button type="button" className={styles.textBtn} onClick={billing.refresh}>{P.retry}</button>
          </div>
        )}

        {data && (
          <div className={styles.summary}>
            <p className={styles.outstanding}>
              {P.outstanding} <bdi className={styles.amount}>₪{formatShekels(summary.outstandingAgorot)}</bdi>
            </p>
            <div className={styles.summaryLine}>
              <span>{counts.join(' · ')}</span>
              {notices > 0 && (
                <button type="button" className={styles.textBtn} aria-expanded={showAttention} aria-controls="attention" onClick={() => setShowAttention(v => !v)}>
                  {COPY.nav.attention(notices)} {showAttention ? '▾' : '▸'}
                </button>
              )}
            </div>
          </div>
        )}

        {billing.importError && <p role="status">{billing.importError}</p>}
        <ImportWarning billing={billing} />
        {showAttention && notices > 0 && <div id="attention"><AttentionPanel billing={freshBilling} onReview={review} /></div>}

        {data && anyBilled && summary.unbilled > 0 && (
          <p className={styles.note}>
            {P.unbilled(summary.unbilled, monthLabel(month))}{' '}
            <button type="button" className={styles.textBtn} onClick={() => onNavigate('calculator')}>{P.billMonth}</button>
          </p>
        )}

        {data && !anyBilled && (
          <div className={styles.empty}>
            <p>{P.emptyBilled}</p>
            <button type="button" className={styles.btnPrimary} onClick={() => onNavigate('calculator')}>{P.billMonth}</button>
          </div>
        )}
        {(anyBilled || summary.rows.length > 0 || (!data && billing.loading)) && (
          <>
            <div className={styles.filters} role="group" aria-label="Filter students">
              {FILTERS.map(id => (
                <button key={id} type="button" aria-pressed={filter === id} className={`${styles.filter} ${filter === id ? styles.filterOn : ''}`} onClick={() => setFilter(id)}>
                  {P.filters[id]} {data && <span className={styles.filterCount}>{filterCount[id]}</span>}
                </button>
              ))}
            </div>

            <div className={`${styles.tableWrap} ${billing.error ? styles.stale : ''}`}>
              <table className={styles.table} aria-busy={billing.loading && !data}>
                <thead>
                  <tr>
                    <SortHeader label="Student" id="name" sort={sort} onSort={toggleSort} />
                    <SortHeader label="Owes" id="owes" sort={sort} onSort={toggleSort} className={styles.num} />
                    <SortHeader label="Status" id="status" sort={sort} onSort={toggleSort} />
                    <th scope="col" className={styles.actionCol}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {!data ? Array.from({ length: SKELETON_ROWS }, (_, i) => (
                    <tr key={i} className={styles.skeletonRow}><td colSpan={4}>{i === 0 ? <span className={styles.srOnly}>{P.loading}</span> : null}<span className={styles.skeleton} /></td></tr>
                  )) : rows.map(row => (
                    <PaymentRow
                      key={`${month}:${row.student.id}`}
                      row={row}
                      billing={freshBilling}
                      paused={paused}
                      defaultMessage={defaultMessage}
                      defaultInvoiceDescription={defaultInvoiceDescription}
                      details={detailsFor(customerDetails, studentRow(row.student))}
                      onCustomerDetailChange={onCustomerDetailChange}
                      open={open?.month === month && open.id === row.student.id ? open.mode : null}
                      onOpen={openPanel}
                      onClose={closePanel}
                      onRecorded={setToast}
                    />
                  ))}
                </tbody>
              </table>
            </div>

            {data && !rows.length && (
              <p className={styles.emptyFilter}>
                {filter === 'action' ? P.emptyAction(monthLabel(month), summary.counts.paid) : P.emptyFilter}{' '}
                {filter !== 'all' && <button type="button" className={styles.textBtn} onClick={() => setFilter('all')}>{P.filters.all}</button>}
              </p>
            )}
          </>
        )}

        <footer className={styles.footer}>
          {last.at && <span>{P.updated(last.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</span>}
          {last.at && ' · '}
          <button type="button" className={styles.textBtn} onClick={billing.refresh} disabled={billing.loading}>{billing.loading ? P.loading : P.refresh}</button>
        </footer>
      </div>

      {toast && (
        <div className={styles.toast} role="status">
          <span>{toast.text}</span>
          <button type="button" className={styles.toastBtn} onClick={() => { setToast(null); review(toast.studentId) }}>{P.correct}</button>
        </div>
      )}
    </div>
  )
}

/**
 * A column heading that sorts the table, with aria-sort on the sorted one.
 * @param {object} props label, id, sort, onSort and className.
 * @returns {import('react').ReactNode} The heading cell.
 */
function SortHeader({ label, id, sort, onSort, className }) {
  const active = sort.key === id
  return (
    <th scope="col" className={className} aria-sort={active ? sort.dir : 'none'}>
      <button type="button" className={styles.sortBtn} onClick={() => onSort(id)}>
        {label}{active && <span aria-hidden="true">{sort.dir === 'ascending' ? ' ↑' : ' ↓'}</span>}
      </button>
    </th>
  )
}

/**
 * One student's row and, when open, its inline panel (mark paid, remind
 * fallback, add phone, payment actions or history).
 * @param {object} props row ({student, status, detail}), billing,
 *   paused, details, onCustomerDetailChange, open (panel mode or null),
 *   onOpen, onClose, onRecorded, defaultMessage and defaultInvoiceDescription.
 * @returns {import('react').ReactNode} The row and its panel.
 */
function PaymentRow({ row, billing, paused, details, onCustomerDetailChange, open, onOpen, onClose, onRecorded, defaultMessage, defaultInvoiceDescription }) {
  const { student, status, detail } = row
  const panelRef = useRef(null)
  const panelId = `panel-${student.id}`
  const owes = student.remainingAgorot > 0
  const stale = !!billing.error || billing.loading
  const name = payerName(details, studentRow(student))
  const inputs = linkInputs({ payerName: name, phone: details.phone, lessonStudent: lessonStudentName(studentRow(student)),
    paymentProfile: details.payment_profile, invoiceDescription: invoiceTemplateFor(details, defaultInvoiceDescription),
    // The billed count isn't known here; the saved invoice fixes it, so reuse the link's.
    numberOfLessons: linkedLessonCount(student.request) })
  const link = stale || paused ? null : usableBillingLink(student.request, inputs)
  const message = buildReminderMessage(name, formatShekels(student.remainingAgorot), link ?? undefined)
  const settled = status === 'paid' || status === 'not_billed'

  useEffect(() => {
    if (!open) return
    panelRef.current?.querySelector('input:not([disabled]), select, button:not([disabled]), summary')?.focus()
  }, [open])

  const remind = event => {
    const win = window.open(buildWhatsAppUrl(details.phone, message), '_blank')
    if (win) {
      win.opener = null
      return
    }
    onOpen(student.id, 'remind', event.currentTarget)
  }

  const pausedLabel = label => paused ? `${label} (${P.pausedReason})` : label
  const action = (mode, label, extra = {}) => (
    <button type="button" className={extra.primary ? styles.btnRow : styles.btnRowSecondary} aria-expanded={open === mode} aria-controls={panelId} disabled={extra.disabled} onClick={e => onOpen(student.id, mode, e.currentTarget)}>
      {label}
    </button>
  )

  let actions = null
  if (status === 'check') actions = action('review', P.review, { primary: true })
  else if (owes) {
    actions = <>
      {details.phone
        ? <button type="button" className={styles.btnRowSecondary} onClick={remind} disabled={paused || stale}>{pausedLabel(P.remind)}</button>
        : action('phone', P.addPhone)}
      {action('pay', pausedLabel(P.markPaid), { primary: true, disabled: paused || stale })}
    </>
  } else if (status === 'paid') actions = action('history', P.history)

  return (
    <>
      <tr className={`${styles.row} ${settled ? styles.muted : ''}`}>
        <td><bdi dir="auto" className={styles.name}>{student.name}</bdi></td>
        <td className={styles.num}>{owes ? <bdi>₪{formatShekels(student.remainingAgorot)}</bdi> : '—'}</td>
        <td><span className={styles.statusCell}><StatusChip status={status} />{detail && <span className={styles.detail}>{!link && detail === COPY.detail.linkReady ? COPY.detail.noLink : detail}</span>}</span></td>
        <td className={styles.actionCol}><span className={styles.actions}>{actions}</span></td>
      </tr>
      {open && (
        <tr className={styles.panelRow}>
          <td colSpan={4}>
            <div id={panelId} ref={panelRef} className={styles.panel} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }}>
              {open === 'pay' && <MarkPaidForm student={student} billing={billing} paused={paused} onDone={onClose} onRecorded={onRecorded} onMore={() => onOpen(student.id, 'review')} />}
              {open === 'remind' && <RemindFallback key={message} message={message} onClose={onClose} paused={stale || paused} />}
              {open === 'phone' && <PhoneForm student={student} onSave={onCustomerDetailChange} onDone={onClose} />}
              {open === 'review' && <BillingActions student={student} billing={billing} previewCharge={student.currentAgorot} defaultOpen contact={{
                phone: details.phone, payer: name, template: paymentMessageTemplateFor(details, defaultMessage),
              }} />}
              {open === 'history' && <History student={student} onMore={() => onOpen(student.id, 'review')} />}
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

/**
 * Records cash or a bank transfer the teacher received. The amount starts at
 * what is owed and can be lowered for a part payment.
 * @param {object} props student, billing, paused (recording is off: preview
 *   or recovery mode), onDone, onRecorded and onMore.
 * @returns {import('react').ReactNode} The form.
 */
function MarkPaidForm({ student, billing, paused, onDone, onRecorded, onMore }) {
  const [source, setSource] = useState('cash')
  const [amount, setAmount] = useState(formatMoney(student.remainingAgorot))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  // One ID per open form, so a retried submit can't record the payment twice.
  const [reviewed, setReviewed] = useState(() => ({ revision: student.revision, actionId: crypto.randomUUID() }))
  const [refused, setRefused] = useState(false)
  const changed = refused || reviewed.revision !== student.revision
  // A refresh can pause recording while the form is open.
  const stale = billing.loading || !!billing.error || paused
  let amountAgorot = null
  try { amountAgorot = toAgorot(amount) } catch { /* shown on submit */ }
  const label = amountAgorot ? formatShekels(amountAgorot) : '…'

  const submit = async event => {
    event.preventDefault()
    if (busy || stale || changed) return
    setError(null)
    let value
    try {
      value = toAgorot(amount)
      if (!value) throw new Error('Enter an amount above zero.')
    } catch (err) { setError(err.message); return }
    setBusy(true)
    try {
      await billing.action('recordManual', { studentId: student.id, revision: reviewed.revision, actionId: reviewed.actionId, amountAgorot: value, source, evidence: MARK_PAID_EVIDENCE })
      onRecorded({ text: P.recorded(formatShekels(value), COPY.source[source], student.name), studentId: student.id })
      onDone()
    } catch (err) {
      if (err.status === 409) {
        setRefused(true)
        await billing.refresh()
        setError(P.balanceChanged)
      } else setError(err.message)
    } finally { setBusy(false) }
  }

  return (
    <form className={styles.form} onSubmit={submit} aria-label={`${P.markPaid}: ${student.name}`}>
      <fieldset className={styles.radios}>
        <legend>{P.received}</legend>
        <label><input type="radio" name="source" value="cash" checked={source === 'cash'} onChange={() => setSource('cash')} disabled={busy} /> {P.cash}</label>
        <label><input type="radio" name="source" value="bank" checked={source === 'bank'} onChange={() => setSource('bank')} disabled={busy} /> {P.bank}</label>
      </fieldset>
      <label className={styles.field}>{P.amount} <input type="number" min="0" step="0.01" value={amount} onChange={e => setAmount(e.target.value)} disabled={busy} required /></label>
      <div className={styles.formActions}>
        <button type="submit" className={styles.btnRow} disabled={busy || stale || changed}>{busy ? P.saving : P.record(label)}</button>
        <button type="button" className={styles.textBtn} onClick={onDone} disabled={busy}>{P.cancel}</button>
        <button type="button" className={`${styles.textBtn} ${styles.more}`} onClick={onMore} disabled={busy}>{P.moreActions} ▸</button>
      </div>
      {changed && <p role="status">Current balance: ₪{formatShekels(student.remainingAgorot)}. <button type="button" disabled={stale || busy} onClick={() => {
        setAmount(formatMoney(student.remainingAgorot))
        setReviewed({ revision: student.revision, actionId: crypto.randomUUID() })
        setRefused(false)
        setError(null)
      }}>Review new amount</button></p>}
      {error && <p className={styles.formError} role="alert">{error}</p>}
    </form>
  )
}

/**
 * The reminder text to copy when WhatsApp couldn't be opened.
 * @param {object} props message and onClose.
 * @returns {import('react').ReactNode} The fallback.
 */
function RemindFallback({ message, onClose, paused }) {
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState(false)
  const copy = async () => {
    setCopyError(false)
    setCopied(false)
    try {
      await navigator.clipboard.writeText(message)
      setCopied(true)
    } catch {
      setCopyError(true)
    }
  }
  return (
    <div className={styles.form}>
      <p>{P.whatsappBlocked}</p>
      <textarea className={styles.message} readOnly value={message} rows={4} dir="auto" />
      <div className={styles.formActions}>
        <button type="button" className={styles.btnRow} onClick={copy} disabled={paused}>{copied ? P.copied : P.copy}</button>
        {copyError && <span role="status">Copy failed. Select and copy the reminder text.</span>}
        <button type="button" className={styles.textBtn} onClick={onClose}>{P.cancel}</button>
      </div>
    </div>
  )
}

/**
 * Saves a missing phone number so the student can be reminded.
 * @param {object} props student, onSave (customer details) and onDone.
 * @returns {import('react').ReactNode} The form.
 */
function PhoneForm({ student, onSave, onDone }) {
  const [phone, setPhone] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const submit = async event => {
    event.preventDefault()
    if (!validateIsraeliPhone(phone)) { setError(P.badPhone); return }
    setBusy(true)
    try {
      await onSave?.(student.name, { phone: phone.trim() })
      onDone()
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  return (
    <form className={styles.form} onSubmit={submit}>
      <label className={styles.field}>{P.phone} <input type="tel" dir="ltr" placeholder="050-1234567" value={phone} onChange={e => { setPhone(e.target.value); setError(null) }} disabled={busy} /></label>
      <div className={styles.formActions}>
        <button type="submit" className={styles.btnRow} disabled={busy}>{busy ? P.saving : P.savePhone}</button>
        <button type="button" className={styles.textBtn} onClick={onDone} disabled={busy}>{P.cancel}</button>
      </div>
      {error && <p className={styles.formError} role="alert">{error}</p>}
    </form>
  )
}

/**
 * A student's recorded payments, newest first.
 * @param {object} props student and onMore.
 * @returns {import('react').ReactNode} The list.
 */
function History({ student, onMore }) {
  const payments = student.payments.filter(p => p.netAgorot > 0)
  return (
    <div className={styles.form}>
      {payments.length ? (
        <ul className={styles.history}>
          {payments.map(p => <li key={p.id}><bdi>₪{formatShekels(p.netAgorot)}</bdi> {COPY.detail.paidBy(COPY.source[p.source] ?? p.source)}</li>)}
        </ul>
      ) : <p>{P.noPayments}</p>}
      <div className={styles.formActions}>
        <button type="button" className={styles.textBtn} onClick={onMore}>{P.moreActions} ▸</button>
      </div>
    </div>
  )
}
