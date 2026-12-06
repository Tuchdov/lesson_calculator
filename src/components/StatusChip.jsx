import { COPY } from '../lib/copy.js'
import styles from './StatusChip.module.css'

/**
 * A payment status as a text chip; colour only backs up the label.
 * @param {object} props status: overdue, waiting, check, paid or not_billed.
 * @returns {import('react').ReactNode} The chip.
 */
export function StatusChip({ status }) {
  return <span className={`${styles.chip} ${styles[status]}`}>{COPY.status[status]}</span>
}
