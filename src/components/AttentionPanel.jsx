import { useState } from 'react'
import { COPY } from '../lib/copy.js'
import { formatMoney, monthLabel } from '../lib/billing.js'
import styles from './AttentionPanel.module.css'

/**
 * The billing notices that wait on the teacher, in one place: Grow reports
 * with no matching link result, Make acknowledgements to check, and old
 * payment links to check in Grow.
 * @param {object} props billing (useBilling) and onReview(studentId), which
 *   opens a student's payment actions.
 * @returns {import('react').ReactNode} The panel, or nothing when empty.
 */
export function AttentionPanel({ billing, onReview }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const data = billing.data
  if (!data) return null
  const legacy = data.students.flatMap(student => student.legacy.map(link => ({ student, link })))
  const notices = data.integrationNotices ?? []
  const unavailable = busy || billing.loading || !!billing.error

  const resolve = async (event, action, input) => {
    event.preventDefault()
    if (unavailable) return
    const form = event.currentTarget
    const evidence = String(new FormData(form).get('evidence'))
    setBusy(true)
    setError(null)
    try {
      await billing.action(action, { ...input, evidence })
      form.reset()
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }

  return (
    <section className={styles.panel} aria-labelledby="attention-title">
      <h3 id="attention-title" className={styles.title}>{COPY.attention.title}</h3>
      <ul className={styles.list}>
        {!!data.unmatchedReports && <li>{COPY.attention.unmatched(data.unmatchedReports)}</li>}
        {data.unmatchedReceipts?.map(report => (
          <li key={report.id}>
            <p>Grow process {report.processId}, transaction {report.transactionId}, ₪{formatMoney(report.amountAgorot)}</p>
            <form className={styles.form} onSubmit={event => resolve(event, 'resolveEvent', { eventId: report.id })}>
              <label>Grow reconciliation evidence <input name="evidence" required minLength={5} maxLength={1000} /></label>
              <button className={styles.button} disabled={unavailable}>Record report reconciled without posting</button>
            </form>
          </li>
        ))}
        {notices.map(notice => (
          <li key={notice.id}>
            <p>{COPY.attention.notice(notice.operation, notice.transactionId, notice.error)}</p>
            {notice.operation === 'approve' && (
              <form className={styles.form} onSubmit={event => resolve(event, 'resolveApproval', { jobId: notice.id })}>
                <label>{COPY.attention.acknowledgement} <input name="evidence" required minLength={5} maxLength={1000} /></label>
                <button className={styles.button} disabled={unavailable}>{COPY.attention.recordAcknowledgement}</button>
              </form>
            )}
          </li>
        ))}
        {legacy.map(({ student, link }) => (
          <li key={link.id} className={styles.row}>
            <span dir="auto">{COPY.attention.legacy(student.name, monthLabel(link.month))}</span>
            <button type="button" className={styles.button} onClick={() => onReview(student.id)}>{COPY.payments.review}</button>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className={styles.error}>{error}</p>}
    </section>
  )
}
