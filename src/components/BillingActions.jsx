import { useState } from 'react'
import { formatMoney, formatShekels, toAgorot, normalizeAlias } from '../lib/billing.js'
import { buildPaymentMessage, buildWhatsAppUrl, DEFAULT_MESSAGE_TEMPLATE } from '../lib/whatsapp.js'
import { COPY } from '../lib/copy.js'
import styles from './BillingActions.module.css'

/**
 * @param {object} props The historical link and its recipient, with an
 *   optional count from a matching calculator result.
 * @returns {import('react').ReactNode} The message fields and send button.
 */
function HistoricalLinkSend({ link, contact, calculatedLessons }) {
  const template = contact.template ?? DEFAULT_MESSAGE_TEMPLATE
  const needsLessonCount = template.includes('{lessons}')
  const [lessonDraft, setLessonDraft] = useState(null)
  const lessonInput = lessonDraft ?? String(calculatedLessons ?? '')
  const lessons = lessonInput === '' ? undefined : Number(lessonInput)
  const canSend = !needsLessonCount || (Number.isSafeInteger(lessons) && lessons >= 0)

  const send = () => {
    const message = buildPaymentMessage(contact.payer, formatShekels(link.amountAgorot), link.month, template, lessons, link.url)
    window.open(buildWhatsAppUrl(contact.phone, message), '_blank', 'noopener')
  }

  return (
    <>
      {needsLessonCount && <label>Lessons in {link.month}
        <input type="number" min="0" step="1" required value={lessonInput} onChange={event => setLessonDraft(event.target.value)} />
      </label>}
      <button type="button" disabled={!canSend} onClick={send}>📱 Send in WhatsApp</button>
    </>
  )
}

/**
 * "Manage payments" for one student: record checked payments, refunds,
 * adjustments, opening balances and renamed calendar names (added or
 * unlinked), and resolve
 * reports, holds and links after checking them in Grow.
 * @param {object} props student (billing view), billing (useBilling plus
 *   prepare), previewCharge (agorot the table shows now), defaultOpen
 *   (start expanded), contact ({phone, payer, template}, to send a historical
 *   link in WhatsApp), and calculation (month and lessons for previewCharge).
 * @returns {import('react').ReactNode} The collapsible actions.
 */
export function BillingActions({ student, billing, previewCharge, defaultOpen = false, contact, calculation }) {
  const [form, setForm] = useState(null)
  const [amount, setAmount] = useState('')
  const [evidence, setEvidence] = useState('')
  const [alias, setAlias] = useState('')
  const [source, setSource] = useState('bank')
  const [error, setError] = useState(null)
  // The server refused the form's revision: only a reopen against the
  // refreshed records can succeed.
  const [refused, setRefused] = useState(false)
  // A submit whose outcome is unknown may have applied, so its details stay
  // fixed: a retry under the same action ID is then idempotent.
  const [locked, setLocked] = useState(false)
  const [busy, setBusy] = useState(false)
  const unavailable = !!billing.error || billing.loading || !billing.data
  const reviewingLegacy = form?.action === 'resolveLegacy'
  const currentInvoice = student.invoices.find(i => i.month === billing.data?.month)
  const defaultAmount = ({ action, paymentId, invoiceId }) => {
    if (action === 'reversePayment') return student.payments.find(p => p.id === paymentId)?.netAgorot ?? 0
    if (action === 'adjustInvoice') return invoiceId === currentInvoice?.id ? previewCharge : student.invoices.find(i => i.id === invoiceId)?.chargeAgorot ?? 0
    if (action === 'openingBalance') return 0
    return student.remainingAgorot
  }
  const open = (action, extra = {}) => {
    const next = { action, actionId: crypto.randomUUID(), revision: student.revision, ...extra }
    setForm(next)
    setAmount(formatMoney(defaultAmount(next)))
    setEvidence('')
    setError(null)
    setRefused(false)
    setLocked(false)
    return next
  }
  // Only a definite refusal reaches here (a locked form keeps its details, so
  // an applied ID replays instead of conflicting), so a new action ID can't
  // record twice. The amount and evidence restart from the refreshed records.
  const reopen = () => open(form.action, Object.fromEntries(Object.entries(form).filter(([key]) => !['action', 'actionId', 'revision'].includes(key))))
  const reviewLegacy = link => {
    const review = open('resolveLegacy', {
      legacyId: link.id,
      providerClosed: true,
      evidence: 'Teacher confirmed the historical link is paid or closed in Grow.',
    })
    void save({ ...review, studentId: student.id })
  }
  const submit = async event => {
    event.preventDefault()
    if (busy || unavailable || refused) return
    if (!reviewingLegacy) setError(null)
    let input
    try {
      input = { ...form, studentId: student.id, evidence: form.evidence ?? evidence }
      if (form.action === 'recordManual' || form.action === 'reversePayment' || form.action === 'openingBalance') input.amountAgorot = toAgorot(amount)
      if (form.action === 'recordManual') input.source = source
      if (form.action === 'adjustInvoice') input.chargeAgorot = toAgorot(amount)
      if (form.action === 'addAlias') input.alias = alias
    } catch (err) {
      // Nothing was sent, so the details stay editable.
      setError(err.message)
      return
    }
    await save(input)
  }
  const save = async input => {
    setBusy(true)
    try {
      await billing.action(input.action, input)
      setForm(null)
    } catch (err) {
      setError(err.message)
      setRefused(!locked && err.status === 409)
      // A 4xx is a definite answer and an unsent request can't apply;
      // anything else may have applied.
      // A later refusal or unsent retry says nothing about the first save.
      // Preserve its details until a replay confirms the original outcome.
      setLocked(previous => previous || (!err.notSent && !(err.status >= 400 && err.status < 500 && err.status !== 408)))
      await billing.refresh()
    } finally { setBusy(false) }
  }
  return (
    <details className={styles.actions} open={defaultOpen || undefined}>
      <summary>Manage payments</summary>
      {student.hold && <p role="status">{student.hold}</p>}
      {student.legacy.map(link => <p key={link.id}>Historical link ({link.month}): ₪{formatMoney(link.amountAgorot)}.
        {link.url && <label> Historical Grow URL <input readOnly value={link.url} /></label>}
        {link.url && contact?.phone && <HistoricalLinkSend link={link} contact={contact}
          calculatedLessons={calculation?.month === link.month && previewCharge === link.amountAgorot ? calculation.lessons : undefined}
        />}
        <button type="button" disabled={!!form || unavailable} onClick={() => reviewLegacy(link)}>{reviewingLegacy && form.legacyId === link.id && busy ? 'Saving…' : 'Record paid / closed status checked in Grow'}</button>
      </p>)}
      {student.pending.map(report => (
        <p key={report.id}>
          Grow transaction {report.transactionId}: ₪{formatMoney(report.amountAgorot)}
          {report.statusCode === '2' && report.supported !== false ? <button type="button" disabled={!!form || unavailable} onClick={() => open('confirmEvent', { eventId: report.id })}>Confirm after checking Grow</button> : <span> — unsupported payment flow; review in Grow.</span>}
          <button type="button" disabled={!!form || unavailable} onClick={() => open('resolveEvent', { eventId: report.id })}>Record report reconciled without posting</button>
        </p>
      ))}
      {[student.request, ...(student.reviewRequests ?? [])].filter(Boolean).map(request => (
        <div key={request.id}>
          <p>Link: {request.state ?? 'needs review'}. {request.reviewReason}</p>
          {request.results?.length ? request.results.map(result => (
            <p key={result.id}>Grow process {result.processId}{result.amountAgorot != null && ` (₪${formatMoney(result.amountAgorot)})`}. <button type="button" disabled={!!form || unavailable} onClick={() => open('closeRequest', { requestId: request.id, resultId: result.id, providerClosed: true, dispatchSettled: true })}>Record closure checked in Grow</button></p>
          )) : <button type="button" disabled={!!form || unavailable} onClick={() => open('closeRequest', { requestId: request.id, providerClosed: true, dispatchSettled: true })}>Record closure checked in Grow</button>}
        </div>
      ))}
      <button type="button" disabled={!!form || unavailable} onClick={() => open('recordManual')}>{COPY.billing.markPaid}</button>
      {!student.invoices.some(i => i.month === '0001-01') && <button type="button" disabled={!!form || unavailable} onClick={() => open('openingBalance')}>Record reviewed opening balance</button>}
      {currentInvoice && <button type="button" disabled={!!form || unavailable} onClick={() => open('adjustInvoice', { invoiceId: currentInvoice.id })}>Adjust saved charge</button>}
      {student.invoices.filter(i => i.month === '0001-01').map(invoice => <button key={invoice.id} type="button" disabled={!!form || unavailable} onClick={() => open('adjustInvoice', { invoiceId: invoice.id })}>Adjust opening balance</button>)}
      <button type="button" disabled={!!form || unavailable} onClick={() => open('addAlias')}>{COPY.billing.linkName}</button>
      {student.aliases?.length > 1 && student.aliases.filter(name => name !== normalizeAlias(student.name)).map(name => <p key={name}>Linked calendar name: {name}
        <button type="button" disabled={!!form || unavailable} onClick={() => open('removeAlias', { alias: name })}>Unlink</button>
      </p>)}
      {student.payments.filter(p => p.netAgorot > 0).map(payment => <p key={payment.id}>
        {payment.source} payment: ₪{formatMoney(payment.netAgorot)}{payment.creditAgorot > 0 && ` (₪${formatMoney(payment.creditAgorot)} unapplied)`}
        <button type="button" disabled={!!form || unavailable} onClick={() => open('reversePayment', { paymentId: payment.id })}>{COPY.billing.correct}</button>
      </p>)}
      {form && (!reviewingLegacy || error) && <form onSubmit={submit}>
        {!reviewingLegacy && <p>{({ removeAlias: `Unlink “${form.alias}”: events under that name will bill on their own again. Records already saved stay with ${student.name}.`, confirmEvent: 'Check the transaction ID, amount, and final paid status in Grow, then record your evidence.', resolveEvent: 'Use only after checking Grow. This dismisses the report without changing balances. Record any real payment or refund separately first.', closeRequest: 'Confirm the Make execution is finished with no further creation retries, the link is closed in Grow, and no payment is in progress. Record evidence of all three checks.', reversePayment: 'This records a refund already made or a correction. It does not send money.', openingBalance: 'Enter only debt you have checked from before your first saved month. Existing links do not establish unpaid debt.' })[form.action]}</p>}
        {['recordManual', 'reversePayment', 'adjustInvoice', 'openingBalance'].includes(form.action) && <label>Amount (₪) <input type="number" min="0" step="0.01" value={amount} disabled={busy || locked} onChange={e => setAmount(e.target.value)} required /></label>}
        {form.action === 'recordManual' && <label>Payment source <select value={source} disabled={busy || locked} onChange={e => setSource(e.target.value)}><option value="bank">Bank transfer</option><option value="cash">Cash</option></select></label>}
        {reviewingLegacy || form.action === 'removeAlias' ? null : form.action === 'addAlias' ? <label>New calendar name <input value={alias} disabled={busy || locked} onChange={e => setAlias(e.target.value)} required /></label> : <label>Evidence / reason <input value={evidence} minLength={5} maxLength={1000} disabled={busy || locked} onChange={e => setEvidence(e.target.value)} required /></label>}
        {(!reviewingLegacy || !refused) && <button type="submit" disabled={busy || unavailable || refused}>{busy ? 'Saving…' : reviewingLegacy ? 'Retry saving' : 'Save checked record'}</button>}
        {/* A locked save may have applied: until the refreshed records show
            whether it did, cancelling drops the action ID a retry replays. */}
        <button type="button" disabled={busy} onClick={() => {
          if (locked && unavailable && !window.confirm('This save may already be recorded, and the records could not be refreshed. Cancel anyway? Check the records before entering it again.')) return
          setForm(null)
        }}>Cancel</button>
        {error && <p role="alert">{error} Check the refreshed records before retrying.</p>}
        {locked && <p role="status">This save may already be recorded. Retry with the same details to confirm it.</p>}
        {refused && !reviewingLegacy && <button type="button" disabled={busy || unavailable} onClick={reopen}>I checked the refreshed records — reopen with them</button>}
      </form>}
    </details>
  )
}
